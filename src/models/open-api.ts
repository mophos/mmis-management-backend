import * as Knex from 'knex';
import { API_KEY_TABLE } from './api-key';

/**
 * Open API: ให้โรงพยาบาลดึงข้อมูลดิบทุกตาราง/view ในฐานข้อมูลของตัวเอง (อ่านอย่างเดียว)
 *
 * ความปลอดภัยของชื่อตาราง: SQL ใส่ชื่อตารางเป็น parameter ไม่ได้ จึงห้ามเอาชื่อจาก URL
 * ไปต่อ SQL ตรงๆ ทุกชื่อต้องเจอใน catalog ที่โหลดจาก information_schema ของ DB ตัวเองก่อน
 * (ตรงทุกตัวอักษร) แล้วใช้ "ชื่อจาก catalog" ประกอบ SQL ใน backtick เท่านั้น
 * ผลพลอยได้คือข้าม DB ไปอ่านของ รพ. อื่นไม่ได้
 *
 * ตาราง/คอลัมน์ที่ซ่อน ต้องหายไปทุกที่ (ไม่อยู่ในรายชื่อ ไม่อยู่ใน schema ดึงข้อมูลแล้วได้ 404)
 */

/** ความลับของระบบ ไม่ส่งออกทั้งตาราง */
export const HIDDEN_TABLES: string[] = [
  'sys_token',            // token DMSIC
  'um_trusted_devices',   // อุปกรณ์ที่ข้าม 2FA ได้
  API_KEY_TABLE           // key ของ Open API เอง
];

/**
 * คอลัมน์ความลับ (ใช้กับทุกตารางและทุก view): ชื่อมีคำเหล่านี้เป็น "คำ" (คั่นด้วย _ หรือต้น/ท้ายชื่อ)
 * เช่น password, password_md5_legacy, totp_secret, token, device_hash
 */
const HIDDEN_COLUMN_PATTERN = /(^|_)(password|passwd|pwd|secret|token|hash|salt|otp|totp_secret)(_|$)/i;

/** คอลัมน์ที่ชื่อเข้า pattern แต่เป็นแค่สถานะ ไม่ใช่ความลับ */
const ALLOWED_COLUMNS: string[] = ['must_change_password', 'password_algo', 'password_changed_at'];

export const LIMIT_DEFAULT = 1000;
export const LIMIT_MAX = 5000;
export const OFFSET_MAX = 100000;
export const QUERY_TIMEOUT_MS = 30000;

const CATALOG_TTL_MS = 5 * 60 * 1000;
/** ตาราง/view ที่ไม่มี PK เดี่ยว เรียงด้วยคอลัมน์ที่มองเห็นได้ไม่เกินเท่านี้ (ข้ามชนิดข้อความยาว/binary) */
const MAX_ORDER_COLUMNS = 16;
const UNSORTABLE_TYPES = ['tinytext', 'text', 'mediumtext', 'longtext', 'tinyblob', 'blob',
  'mediumblob', 'longblob', 'json', 'geometry', 'point', 'linestring', 'polygon'];

export interface ColumnInfo {
  name: string;
  data_type: string;
  column_type: string;
  nullable: boolean;
  primary_key: boolean;
}

export interface ObjectInfo {
  name: string;
  type: 'table' | 'view';
  rows_estimate: number | null;
  primary_key: string[];
  columns: ColumnInfo[];
}

export function isHiddenColumn(column: string): boolean {
  const lower = String(column).toLowerCase();
  if (ALLOWED_COLUMNS.indexOf(lower) > -1) {
    return false;
  }
  return HIDDEN_COLUMN_PATTERN.test(lower);
}

export function isHiddenTable(table: string): boolean {
  return HIDDEN_TABLES.indexOf(String(table).toLowerCase()) > -1;
}

/** ใส่ backtick ให้ชื่อที่มาจาก catalog (กัน backtick ในชื่อด้วยการซ้อน) */
export function quoteIdent(name: string): string {
  return '`' + String(name).replace(/`/g, '``') + '`';
}

/** ดึงค่าจากแถวของ information_schema โดยไม่สนตัวพิมพ์ของชื่อคอลัมน์ (MySQL 5.7/8 ต่างกัน) */
function pick(row: any, key: string): any {
  if (row[key] !== undefined) { return row[key]; }
  const lower = key.toLowerCase();
  for (const k of Object.keys(row)) {
    if (k.toLowerCase() === lower) { return row[k]; }
  }
  return undefined;
}

function rowsOf(result: any): any[] {
  // knex.raw ของ mysql คืน [rows, fields]
  return Array.isArray(result) ? result[0] : result;
}

/**
 * สร้าง catalog จากผล information_schema (แยกเป็นฟังก์ชันล้วนเพื่อทดสอบได้โดยไม่ต้องมี DB)
 * ตาราง/คอลัมน์ที่ซ่อนถูกตัดออกที่นี่ที่เดียว ทุก route ใช้ catalog นี้ จึงหายไปทุกที่
 */
export function buildCatalog(tableRows: any[], columnRows: any[], pkRows: any[]): Map<string, ObjectInfo> {
  const catalog = new Map<string, ObjectInfo>();

  for (const t of tableRows) {
    const name = String(pick(t, 'TABLE_NAME'));
    if (isHiddenTable(name)) { continue; }
    const rawType = String(pick(t, 'TABLE_TYPE') || '').toUpperCase();
    const isView = rawType === 'VIEW';
    const rows = pick(t, 'TABLE_ROWS');
    catalog.set(name, {
      name: name,
      type: isView ? 'view' : 'table',
      rows_estimate: isView || rows === null || rows === undefined ? null : +rows,
      primary_key: [],
      columns: []
    });
  }

  const pkByTable = new Map<string, string[]>();
  for (const k of pkRows) {
    const table = String(pick(k, 'TABLE_NAME'));
    if (!pkByTable.has(table)) { pkByTable.set(table, []); }
    pkByTable.get(table).push(String(pick(k, 'COLUMN_NAME')));
  }

  for (const c of columnRows) {
    const table = String(pick(c, 'TABLE_NAME'));
    const info = catalog.get(table);
    if (!info) { continue; }
    const column = String(pick(c, 'COLUMN_NAME'));
    if (isHiddenColumn(column)) { continue; }
    const pk = pkByTable.get(table) || [];
    info.columns.push({
      name: column,
      data_type: String(pick(c, 'DATA_TYPE') || '').toLowerCase(),
      column_type: String(pick(c, 'COLUMN_TYPE') || ''),
      nullable: String(pick(c, 'IS_NULLABLE')).toUpperCase() === 'YES',
      primary_key: pk.indexOf(column) > -1
    });
  }

  catalog.forEach((info, name) => {
    const pk = pkByTable.get(name) || [];
    const visible = info.columns.map(c => c.name);
    // ใช้ PK เรียงได้ก็ต่อเมื่อทุกคอลัมน์ของ PK มองเห็นได้ (PK ที่เป็นความลับไม่ใช้)
    info.primary_key = pk.length && pk.every(p => visible.indexOf(p) > -1) ? pk : [];
    if (!info.columns.length) {
      catalog.delete(name);   // ทุกคอลัมน์เป็นความลับ = ไม่มีอะไรให้ดึง ซ่อนทั้งตาราง
    }
  });

  return catalog;
}

export interface DataQueryInput {
  limit: number;
  offset: number | null;
  after: string | null;
}

/**
 * ประกอบ SQL ดึงข้อมูล (ฟังก์ชันล้วน ทดสอบได้)
 * - เลือกเฉพาะคอลัมน์ที่มองเห็นได้ ไม่ใช้ SELECT * จริง (กันคอลัมน์ความลับหลุด)
 * - เรียงตาม PK เสมอ ไม่มี PK เรียงตามคอลัมน์ที่มองเห็นได้ กันแถวซ้ำ/หายระหว่างหน้า
 * - after ใช้ได้เฉพาะ PK คอลัมน์เดียว (keyset: เร็วเท่ากันทุกหน้า)
 */
export function buildDataQuery(info: ObjectInfo, input: DataQueryInput): { sql: string, bindings: any[] } {
  const columns = info.columns.map(c => quoteIdent(c.name)).join(', ');
  let orderBy: string[];
  if (info.primary_key.length) {
    orderBy = info.primary_key.map(quoteIdent);
  } else {
    orderBy = info.columns
      .filter(c => UNSORTABLE_TYPES.indexOf(c.data_type) === -1)
      .slice(0, MAX_ORDER_COLUMNS)
      .map(c => quoteIdent(c.name));
  }

  const bindings: any[] = [];
  let sql = `SELECT ${columns} FROM ${quoteIdent(info.name)}`;
  if (input.after !== null) {
    sql += ` WHERE ${quoteIdent(info.primary_key[0])} > ?`;
    bindings.push(input.after);
  }
  if (orderBy.length) {
    sql += ` ORDER BY ${orderBy.join(', ')}`;
  }
  sql += ' LIMIT ?';
  bindings.push(input.limit);
  if (input.offset !== null && input.offset > 0) {
    sql += ' OFFSET ?';
    bindings.push(input.offset);
  }
  return { sql: sql, bindings: bindings };
}

export class OpenApiModel {
  private cache: { at: number, catalog: Map<string, ObjectInfo> } = null;
  private loading: Promise<Map<string, ObjectInfo>> = null;

  /** catalog ของ DB ปัจจุบัน cache ไว้ 5 นาที (ตารางใหม่จะเห็นภายใน 5 นาที) */
  getCatalog(knex: Knex): Promise<Map<string, ObjectInfo>> {
    if (this.cache && Date.now() - this.cache.at < CATALOG_TTL_MS) {
      return Promise.resolve(this.cache.catalog);
    }
    if (!this.loading) {
      this.loading = this.loadCatalog(knex)
        .then(catalog => {
          this.cache = { at: Date.now(), catalog: catalog };
          this.loading = null;
          return catalog;
        }, err => {
          this.loading = null;
          throw err;
        });
    }
    return this.loading;
  }

  private async loadCatalog(knex: Knex): Promise<Map<string, ObjectInfo>> {
    const tables = rowsOf(await knex.raw(
      `SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE()`));
    const columns = rowsOf(await knex.raw(
      `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, ORDINAL_POSITION
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
        ORDER BY TABLE_NAME, ORDINAL_POSITION`));
    const pks = rowsOf(await knex.raw(
      `SELECT TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION
         FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'PRIMARY'
        ORDER BY TABLE_NAME, ORDINAL_POSITION`));
    return buildCatalog(tables, columns, pks);
  }

  async getData(knex: Knex, info: ObjectInfo, input: DataQueryInput): Promise<any[]> {
    const q = buildDataQuery(info, input);
    // max_execution_time ของ session ตัดฝั่ง MySQL อยู่แล้ว timeout ของ knex เป็นตัวสำรอง
    return rowsOf(await knex.raw(q.sql, q.bindings).timeout(QUERY_TIMEOUT_MS + 5000));
  }
}
