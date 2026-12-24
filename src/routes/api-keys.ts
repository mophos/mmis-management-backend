import * as express from 'express';

import { UserModel } from '../models/user';
import { PasswordModel } from '../models/password';
import { isSecurityReady } from '../models/security-feature';
import {
  ApiKeyModel, generateKey, MAX_ACTIVE_KEYS, MIN_DAYS, MAX_DAYS
} from '../models/api-key';

/**
 * จัดการ API key ของ Open API (หน้า "API Key" ในเมนูผู้ดูแล)
 * mount ที่ /api-keys ผ่าน middleware auth ของ app.ts = ต้องมีสิทธิ์ UM_ADMIN
 *
 *   GET  /api-keys              รายการ key (ไม่มี hash ไม่มี key เต็ม)
 *   POST /api-keys              สร้าง key ใหม่ { name, days, password } → คืน key เต็มครั้งเดียว
 *   POST /api-keys/:id/revoke   ยกเลิก key
 */
const router = express.Router();
const apiKeyModel = new ApiKeyModel();
const userModel = new UserModel();
const passwordModel = new PasswordModel();

/** กันการเดารหัสผ่านผ่านหน้านี้: ผิดเกิน 5 ครั้งใน 15 นาที ต่อผู้ใช้ ให้รอ */
const MAX_PASSWORD_FAILS = 5;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const passwordFails = new Map<string, { start: number, count: number }>();

function tooManyFails(userId: string): boolean {
  const f = passwordFails.get(userId);
  if (!f) { return false; }
  if (Date.now() - f.start > FAIL_WINDOW_MS) {
    passwordFails.delete(userId);
    return false;
  }
  return f.count >= MAX_PASSWORD_FAILS;
}

function recordFail(userId: string) {
  const f = passwordFails.get(userId);
  if (!f || Date.now() - f.start > FAIL_WINDOW_MS) {
    passwordFails.set(userId, { start: Date.now(), count: 1 });
  } else {
    f.count++;
  }
}

router.get('/', async (req, res) => {
  const db = req.db;
  try {
    await apiKeyModel.ensureTable(db);
    const rows = await apiKeyModel.list(db);
    res.send({ ok: true, rows: rows, maxActive: MAX_ACTIVE_KEYS, minDays: MIN_DAYS, maxDays: MAX_DAYS });
  } catch (error) {
    res.send({ ok: false, error: error.message });
  } finally {
    db.destroy();
  }
});

router.post('/', async (req, res) => {
  const db = req.db;
  const decoded: any = req.decoded || {};
  const userId = String(decoded.id || '');
  try {
    const name = String(req.body.name || '').trim();
    const days = +req.body.days;
    const password = String(req.body.password || '');

    if (!name || name.length > 100) {
      return res.send({ ok: false, error: 'กรุณาระบุชื่อ key (ไม่เกิน 100 ตัวอักษร) เช่น ระบบรายงานของ รพ.' });
    }
    if (!Number.isInteger(days) || days < MIN_DAYS || days > MAX_DAYS) {
      return res.send({ ok: false, error: `อายุ key ต้องเป็น ${MIN_DAYS}–${MAX_DAYS} วัน` });
    }
    if (!userId) {
      return res.send({ ok: false, error: 'ไม่พบข้อมูลผู้ใช้ กรุณาเข้าสู่ระบบใหม่' });
    }
    if (tooManyFails(userId)) {
      return res.send({ ok: false, error: 'ยืนยันรหัสผ่านผิดหลายครั้ง กรุณารอ 15 นาที' });
    }

    // ยืนยันรหัสผ่านของผู้ที่ login อยู่ ก่อนออก key (key เปิดข้อมูลทั้งฐานข้อมูลของ รพ.)
    const securityReady = await isSecurityReady(db);
    const current: any = await userModel.securityStatusPassword(db, userId, securityReady);
    const algo = securityReady && current.length ? current[0].password_algo : 'md5';
    if (!current.length || !passwordModel.verify(password, current[0].password, algo)) {
      recordFail(userId);
      return res.send({ ok: false, error: 'รหัสผ่านไม่ถูกต้อง' });
    }
    passwordFails.delete(userId);

    await apiKeyModel.ensureTable(db);
    if (await apiKeyModel.countActive(db) >= MAX_ACTIVE_KEYS) {
      return res.send({
        ok: false,
        error: `มี key ที่ใช้งานอยู่ครบ ${MAX_ACTIVE_KEYS} ตัวแล้ว กรุณายกเลิกตัวที่ไม่ใช้ก่อน`
      });
    }

    const generated = generateKey(process.env.DB_NAME);
    const ids: any = await apiKeyModel.insert(db, {
      prefix: generated.prefix,
      hash: generated.hash,
      name: name,
      days: days,
      createdBy: decoded.id,
      createdByName: decoded.fullname
    });
    const created: any = await apiKeyModel.getById(db, ids[0]);

    console.log(`[api-keys] create id=${ids[0]} prefix=${generated.prefix} days=${days} by user=${userId}`);
    res.send({
      ok: true,
      key: generated.key,      // แสดงครั้งเดียว ไม่มีทางเรียกดูอีก
      row: created[0]
    });
  } catch (error) {
    res.send({ ok: false, error: error.message });
  } finally {
    db.destroy();
  }
});

router.post('/:id/revoke', async (req, res) => {
  const db = req.db;
  const decoded: any = req.decoded || {};
  try {
    const id = +req.params.id;
    if (!Number.isInteger(id) || id < 1) {
      return res.send({ ok: false, error: 'ไม่พบ key' });
    }
    await apiKeyModel.ensureTable(db);
    const updated = await apiKeyModel.revoke(db, id, decoded.id);
    if (!updated) {
      return res.send({ ok: false, error: 'ไม่พบ key หรือถูกยกเลิกไปแล้ว' });
    }
    console.log(`[api-keys] revoke id=${id} by user=${decoded.id}`);
    // Open API cache ผลตรวจ key ไว้ 30 วินาที การยกเลิกจึงมีผลภายใน 30 วินาที
    res.send({ ok: true });
  } catch (error) {
    res.send({ ok: false, error: error.message });
  } finally {
    db.destroy();
  }
});

export default router;
