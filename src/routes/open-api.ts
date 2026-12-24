import * as express from 'express';
import * as Knex from 'knex';

import { ApiKeyModel, KEY_PATTERN, hashKey } from '../models/api-key';
import {
  OpenApiModel, ObjectInfo, LIMIT_DEFAULT, LIMIT_MAX, OFFSET_MAX, QUERY_TIMEOUT_MS
} from '../models/open-api';

/**
 * Open API v1 (อ่านอย่างเดียว) mount ที่ /open/v1 ภายนอกเรียกผ่าน
 *   https://<รหัส>.moph.go.th/api/um/open/v1/...   พร้อม header X-API-Key
 *
 *   GET /tables              รายชื่อตาราง
 *   GET /views               รายชื่อ view
 *   GET /schema/:name        คอลัมน์ของตาราง/view
 *   GET /data/:name          ข้อมูล ?limit=&offset=  หรือ  ?limit=&after=
 *
 * ไม่ใช้ Knex ต่อ request แบบ route อื่น ใช้ pool ของตัวเองที่สร้างครั้งเดียว:
 *  - dataDb: อ่านอย่างเดียว (SET SESSION TRANSACTION READ ONLY) + max_execution_time
 *            สูงสุด 2 connection ต่อ รพ. ดึงหนักแค่ไหนก็ไม่แย่ connection ของผู้ใช้หน้าจอ
 *  - keyDb:  ตรวจ key / บันทึก last_used_at (1 connection)
 */

const router = express.Router();
const apiKeyModel = new ApiKeyModel();
const openApiModel = new OpenApiModel();

const RATE_LIMIT_PER_MINUTE = 60;
const KEY_CACHE_MS = 30 * 1000;      // ยกเลิก key แล้วมีผลภายใน 30 วินาที
const TOUCH_INTERVAL_MS = 60 * 1000; // บันทึก last_used_at ไม่ถี่กว่านาทีละครั้งต่อ key
const FAIL_DELAY_MS = 500;           // หน่วงคำตอบเมื่อ key ผิด กันการเดา

function baseConnection(): any {
  return {
    host: process.env.DB_HOST,
    port: +process.env.DB_PORT,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    charset: 'utf8mb4',
    // วันที่/เวลาส่งเป็นข้อความตามที่เก็บ ไม่ให้ JS แปลงเป็น UTC (เวลาเลื่อน 7 ชม.)
    dateStrings: true,
    // BIGINT ที่เกิน 2^53 ส่งเป็นข้อความ (ไม่เพี้ยน) ที่เหลือเป็นตัวเลขตามปกติ
    supportBigNumbers: true,
    bigNumberStrings: false,
    typeCast: castField
  };
}

/** DECIMAL เป็นข้อความ (ไม่เสียความละเอียด) · binary เป็น base64 · BIT เป็นตัวเลข */
function castField(field: any, next: () => any): any {
  if (field.type === 'NEWDECIMAL' || field.type === 'DECIMAL') {
    return field.string();
  }
  if (field.type === 'BIT') {
    const buf = field.buffer();
    if (buf === null) { return null; }
    return buf.length <= 6 ? buf.readUIntBE(0, buf.length) : buf.toString('hex');
  }
  // charset 63 = binary: มีทั้งคอลัมน์ binary จริง (schema ปัจจุบันไม่มี) และผลของนิพจน์ใน view
  // ที่ MySQL ตีเป็น binary (เช่น view_stock_card_borrow_others.dst_warehouse_id)
  // ถ้าเป็น UTF-8 ที่ถูกต้องส่งเป็นข้อความ ถ้าไม่ใช่ (binary จริง) ส่งเป็น base64
  const binaryTypes = ['TINY_BLOB', 'MEDIUM_BLOB', 'LONG_BLOB', 'BLOB', 'STRING', 'VAR_STRING', 'GEOMETRY'];
  const charsetNr = field.packet ? field.packet.charsetNr : field.charsetNr;
  if (charsetNr === 63 && binaryTypes.indexOf(field.type) > -1) {
    const buf: Buffer = field.buffer();
    if (buf === null) { return null; }
    const text = buf.toString('utf8');
    return Buffer.from(text, 'utf8').equals(buf) ? text : buf.toString('base64');
  }
  return next();
}

function runAll(conn: any, sqls: string[], done: (err: any, conn: any) => void) {
  const nextSql = (i: number) => {
    if (i >= sqls.length) { return done(null, conn); }
    conn.query(sqls[i], (err: any) => err ? done(err, conn) : nextSql(i + 1));
  };
  nextSql(0);
}

let dataDb: Knex = null;
let keyDb: Knex = null;

function getDataDb(): Knex {
  if (!dataDb) {
    dataDb = Knex({
      client: 'mysql',
      connection: baseConnection(),
      pool: {
        min: 0,
        max: 2,
        afterCreate: (conn: any, done: any) => runAll(conn, [
          'SET SESSION TRANSACTION READ ONLY',
          `SET SESSION max_execution_time = ${QUERY_TIMEOUT_MS}`
        ], done)
      } as any,
      acquireConnectionTimeout: 60000
    });
  }
  return dataDb;
}

function getKeyDb(): Knex {
  if (!keyDb) {
    keyDb = Knex({
      client: 'mysql',
      connection: baseConnection(),
      pool: { min: 0, max: 1 },
      acquireConnectionTimeout: 10000
    });
  }
  return keyDb;
}

let tableReady: PromiseLike<any> = null;
function ensureKeyTable(): PromiseLike<any> {
  if (!tableReady) {
    tableReady = apiKeyModel.ensureTable(getKeyDb()).catch((err: any) => {
      tableReady = null;
      throw err;
    });
  }
  return tableReady;
}

// ---------- ตรวจ key + rate limit ----------

interface CachedKey { id: number; prefix: string; expiresAt: string; checkedAt: number; }
const keyCache = new Map<string, CachedKey>();
const lastTouch = new Map<number, number>();
const rateWindow = new Map<number, { start: number, count: number }>();

function sendError(res: express.Response, status: number, code: string, error: string) {
  res.status(status).send({ ok: false, code: code, error: error });
}

function deny(res: express.Response) {
  setTimeout(() => sendError(res, 401, 'INVALID_API_KEY',
    'API key ไม่ถูกต้อง หมดอายุ หรือถูกยกเลิก (ส่งใน header X-API-Key)'), FAIL_DELAY_MS);
}

async function apiKeyAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const started = Date.now();
  res.locals.started = started;
  const key = String(req.headers['x-api-key'] || '').trim();
  if (!KEY_PATTERN.test(key)) {
    return deny(res);
  }

  try {
    const hash = hashKey(key);
    let cached = keyCache.get(hash);
    if (!cached || started - cached.checkedAt > KEY_CACHE_MS) {
      await ensureKeyTable();
      const rows: any = await apiKeyModel.findActiveByHash(getKeyDb(), hash);
      if (!rows.length) {
        keyCache.delete(hash);
        return deny(res);
      }
      cached = {
        id: rows[0].api_key_id,
        prefix: rows[0].key_prefix,
        expiresAt: formatDate(rows[0].expires_at),
        checkedAt: started
      };
      keyCache.set(hash, cached);
    }
    // วันหมดอายุตรวจด้วย NOW() ของ MySQL ทุกครั้งที่ cache หมด (ทุก 30 วินาที) ไม่เทียบกับนาฬิกาของ node
    // เพราะ timezone ของ container กับ MySQL อาจไม่ตรงกัน

    res.locals.keyPrefix = cached.prefix;
    res.setHeader('X-API-Key-Expires', cached.expiresAt);

    // rate limit ต่อ key แบบหน้าต่าง 1 นาที (pm2 รัน process เดียว เก็บในหน่วยความจำได้)
    const w = rateWindow.get(cached.id);
    if (!w || started - w.start >= 60000) {
      rateWindow.set(cached.id, { start: started, count: 1 });
    } else if (w.count >= RATE_LIMIT_PER_MINUTE) {
      res.setHeader('Retry-After', String(Math.ceil((w.start + 60000 - started) / 1000)));
      return sendError(res, 429, 'RATE_LIMITED', `เรียกได้ไม่เกิน ${RATE_LIMIT_PER_MINUTE} ครั้งต่อนาที`);
    } else {
      w.count++;
    }

    const touched = lastTouch.get(cached.id) || 0;
    if (started - touched > TOUCH_INTERVAL_MS) {
      lastTouch.set(cached.id, started);
      apiKeyModel.touch(getKeyDb(), cached.id).catch((err: any) =>
        console.error('[open-api] touch last_used_at fail:', err.message));
    }
    next();
  } catch (error) {
    console.error('[open-api] auth error:', error.message);
    sendError(res, 503, 'UNAVAILABLE', 'ระบบไม่พร้อมให้บริการชั่วคราว');
  }
}

function formatDate(value: any): string {
  if (!value) { return ''; }
  if (typeof value === 'string') { return value; }
  const d: Date = value;
  const p = (n: number) => (n < 10 ? '0' : '') + n;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** บันทึกทุกคำขอ (ไม่บันทึก key เต็ม) */
function logRequest(req: express.Request, res: express.Response, extra: string) {
  const ms = Date.now() - (res.locals.started || Date.now());
  console.log(`[open-api] ${res.locals.keyPrefix || '-'} ${req.method} ${req.path} ${res.statusCode} ${ms}ms ${extra}`);
}

router.use(apiKeyAuth);

// ---------- routes ----------

async function catalogOrFail(res: express.Response): Promise<Map<string, ObjectInfo>> {
  try {
    return await openApiModel.getCatalog(getDataDb());
  } catch (error) {
    console.error('[open-api] catalog error:', error.message);
    sendError(res, 503, 'UNAVAILABLE', 'อ่านรายชื่อตารางไม่สำเร็จ ลองใหม่ภายหลัง');
    return null;
  }
}

function listOf(catalog: Map<string, ObjectInfo>, type: 'table' | 'view') {
  const out: any[] = [];
  catalog.forEach(info => {
    if (info.type === type) {
      out.push(type === 'table'
        ? { name: info.name, rows_estimate: info.rows_estimate, primary_key: info.primary_key }
        : { name: info.name, primary_key: info.primary_key });
    }
  });
  out.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return out;
}

router.get('/tables', async (req, res) => {
  const catalog = await catalogOrFail(res);
  if (!catalog) { return; }
  const tables = listOf(catalog, 'table');
  res.send({ ok: true, count: tables.length, tables: tables });
  logRequest(req, res, `count=${tables.length}`);
});

router.get('/views', async (req, res) => {
  const catalog = await catalogOrFail(res);
  if (!catalog) { return; }
  const views = listOf(catalog, 'view');
  res.send({ ok: true, count: views.length, views: views });
  logRequest(req, res, `count=${views.length}`);
});

function notFound(res: express.Response, name: string) {
  sendError(res, 404, 'NOT_FOUND', `ไม่พบตารางหรือ view ชื่อ ${String(name).substring(0, 64)}`);
}

router.get('/schema/:name', async (req, res) => {
  const catalog = await catalogOrFail(res);
  if (!catalog) { return; }
  const info = catalog.get(req.params.name);
  if (!info) { notFound(res, req.params.name); return logRequest(req, res, ''); }
  res.send({
    ok: true,
    name: info.name,
    type: info.type,
    primary_key: info.primary_key,
    supports_after: info.primary_key.length === 1,
    columns: info.columns
  });
  logRequest(req, res, `name=${info.name}`);
});

/** จำนวนเต็มไม่ติดลบจาก query string (ไม่ใช่ตัวเลขล้วน = null) */
function parseUInt(value: any): number | null {
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value)) { return null; }
  return parseInt(value, 10);
}

router.get('/data/:name', async (req, res) => {
  const catalog = await catalogOrFail(res);
  if (!catalog) { return; }
  const info = catalog.get(req.params.name);
  if (!info) { notFound(res, req.params.name); return logRequest(req, res, ''); }

  const q: any = req.query;
  const hasOffset = q.offset !== undefined;
  const hasAfter = q.after !== undefined;

  let limit = LIMIT_DEFAULT;
  if (q.limit !== undefined) {
    const v = parseUInt(q.limit);
    if (v === null || v < 1 || v > LIMIT_MAX) {
      return sendError(res, 400, 'BAD_LIMIT', `limit ต้องเป็นจำนวนเต็ม 1–${LIMIT_MAX}`);
    }
    limit = v;
  }
  if (hasOffset && hasAfter) {
    return sendError(res, 400, 'BAD_PARAMS', 'ใช้ offset หรือ after อย่างใดอย่างหนึ่ง');
  }

  const singlePk = info.primary_key.length === 1;
  let offset: number | null = null;
  let after: string | null = null;

  if (hasOffset) {
    const v = parseUInt(q.offset);
    if (v === null) {
      return sendError(res, 400, 'BAD_OFFSET', 'offset ต้องเป็นจำนวนเต็มไม่ติดลบ');
    }
    // ตารางที่มี PK เดี่ยวจำกัด offset (ลึกมากแล้ว MySQL ต้องอ่านทิ้งเยอะ) ให้ใช้ after แทน
    if (singlePk && v > OFFSET_MAX) {
      return sendError(res, 400, 'OFFSET_TOO_LARGE',
        `offset เกิน ${OFFSET_MAX} ให้ใช้ after=<ค่า ${info.primary_key[0]} ของแถวสุดท้าย> แทน (ดู next ในผลลัพธ์)`);
    }
    offset = v;
  }
  if (hasAfter) {
    if (!singlePk) {
      return sendError(res, 400, 'AFTER_NOT_SUPPORTED', 'ตาราง/view นี้ไม่มี primary key คอลัมน์เดียว ใช้ offset แทน');
    }
    if (typeof q.after !== 'string' || q.after.length > 200) {
      return sendError(res, 400, 'BAD_AFTER', 'after ไม่ถูกต้อง');
    }
    after = q.after;
  }

  try {
    const rows = await openApiModel.getData(getDataDb(), info, { limit: limit, offset: offset, after: after });
    let next: string = null;
    if (rows.length === limit) {
      // path ต่อจากฐานของ API (https://<รหัส>.moph.go.th/api/um/open/v1) เพราะ backend ไม่รู้ prefix ที่ nginx ตัดออก
      const base = `/data/${encodeURIComponent(info.name)}?limit=${limit}`;
      if (singlePk) {
        const last = rows[rows.length - 1][info.primary_key[0]];
        next = `${base}&after=${encodeURIComponent(String(last))}`;
      } else {
        next = `${base}&offset=${(offset || 0) + limit}`;
      }
    }
    res.send({
      ok: true,
      name: info.name,
      count: rows.length,
      limit: limit,
      offset: offset,
      after: after,
      next: next,
      data: rows
    });
    logRequest(req, res, `name=${info.name} limit=${limit} offset=${offset} after=${after !== null ? 'yes' : 'no'} rows=${rows.length}`);
  } catch (error) {
    // 3024 = ER_QUERY_TIMEOUT (max_execution_time)
    if (error.errno === 3024 || error.name === 'TimeoutError') {
      sendError(res, 504, 'QUERY_TIMEOUT', `ดึงข้อมูลเกิน ${QUERY_TIMEOUT_MS / 1000} วินาที ลองลด limit`);
    } else {
      console.error('[open-api] data error:', info.name, error.code || '', error.message);
      sendError(res, 500, 'QUERY_FAILED', 'ดึงข้อมูลไม่สำเร็จ');
    }
    logRequest(req, res, `name=${info.name} error=${error.code || error.name}`);
  }
});

router.use((req, res) => sendError(res, 404, 'NOT_FOUND', 'ไม่มี endpoint นี้'));

export default router;
