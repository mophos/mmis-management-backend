import * as Knex from 'knex';
import * as crypto from 'crypto';

/**
 * API key สำหรับ Open API (ให้โรงพยาบาลดึงข้อมูลดิบของตัวเองผ่าน HTTPS)
 *
 * - key เต็มแสดงครั้งเดียวตอนสร้าง ในฐานข้อมูลเก็บแค่ SHA-256 ของ key + prefix ไว้ระบุตัว
 * - อายุ 1–30 วัน ต้องสร้างใหม่ก่อนหมด (สร้างตัวใหม่ได้ก่อนตัวเก่าหมด ใช้คู่กันได้)
 * - ใช้งานพร้อมกันได้ไม่เกิน MAX_ACTIVE_KEYS ตัว
 *
 * ตารางนี้ถูกซ่อนจาก Open API เสมอ (ดู HIDDEN_TABLES ใน open-api.ts)
 */
export const API_KEY_TABLE = 'um_api_keys';
export const MAX_ACTIVE_KEYS = 5;
export const MIN_DAYS = 1;
export const MAX_DAYS = 30;

const KEY_RANDOM_LENGTH = 32;
const PREFIX_LENGTH = 16;
const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** รูปแบบ key: mmis_<รหัส รพ. หรือ x>_<สุ่ม 32 ตัว base62> */
export const KEY_PATTERN = /^mmis_[0-9a-z]{1,10}_[A-Za-z0-9]{32}$/;

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS \`${API_KEY_TABLE}\` (
  api_key_id      INT NOT NULL AUTO_INCREMENT,
  key_prefix      VARCHAR(24)  NOT NULL,
  key_hash        CHAR(64)     NOT NULL,
  name            VARCHAR(100) NOT NULL,
  created_by      INT          NULL COMMENT 'um_users.user_id',
  created_by_name VARCHAR(200) NULL,
  created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at      DATETIME     NOT NULL,
  last_used_at    DATETIME     NULL,
  revoked_at      DATETIME     NULL,
  revoked_by      INT          NULL COMMENT 'um_users.user_id',
  PRIMARY KEY (api_key_id),
  UNIQUE KEY uq_um_api_keys_hash (key_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='API key ของ Open API (เก็บเฉพาะ hash)'`;

export function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key, 'utf8').digest('hex');
}

/** สุ่มแบบไม่เอียง (rejection sampling) จาก crypto.randomBytes */
function randomBase62(length: number): string {
  let out = '';
  while (out.length < length) {
    const bytes = crypto.randomBytes(length * 2);
    for (let i = 0; i < bytes.length && out.length < length; i++) {
      // 248 = 62 * 4 ทิ้งค่าที่ >= 248 เพื่อไม่ให้บางตัวอักษรออกบ่อยกว่า
      if (bytes[i] < 248) {
        out += BASE62[bytes[i] % 62];
      }
    }
  }
  return out;
}

/** รหัส รพ. จากชื่อฐานข้อมูล db_mmis_<รหัส> ใช้ใส่ใน key ให้ดูออกว่าเป็นของที่ไหน */
export function hospcodeTag(dbName: string): string {
  const m = /(\d{5})$/.exec(dbName || '');
  return m ? m[1] : 'x';
}

export function generateKey(dbName: string): { key: string, prefix: string, hash: string } {
  const key = `mmis_${hospcodeTag(dbName)}_${randomBase62(KEY_RANDOM_LENGTH)}`;
  return { key: key, prefix: key.substring(0, PREFIX_LENGTH), hash: hashKey(key) };
}

export class ApiKeyModel {

  /** สร้างตารางถ้ายังไม่มี (เรียกได้หลายครั้ง) */
  ensureTable(knex: Knex) {
    return knex.raw(CREATE_TABLE_SQL);
  }

  /** seconds_left คำนวณด้วย NOW() ของ MySQL หน้าจอจะได้ไม่เพี้ยนถ้า timezone ของ container ไม่ตรงกับ MySQL */
  list(knex: Knex) {
    return knex(API_KEY_TABLE)
      .select('api_key_id', 'key_prefix', 'name', 'created_by_name', 'created_at',
        'expires_at', 'last_used_at', 'revoked_at',
        knex.raw('TIMESTAMPDIFF(SECOND, NOW(), expires_at) AS seconds_left'))
      .orderBy('api_key_id', 'desc');
  }

  async countActive(knex: Knex): Promise<number> {
    const rs: any = await knex(API_KEY_TABLE)
      .count('* as total')
      .whereNull('revoked_at')
      .where('expires_at', '>', knex.raw('NOW()'));
    return +(rs[0] && rs[0].total) || 0;
  }

  /** คืน id ของแถวใหม่ วันหมดอายุคำนวณใน MySQL เพื่อใช้นาฬิกาเดียวกับตอนตรวจ */
  insert(knex: Knex, data: { prefix: string, hash: string, name: string, days: number,
    createdBy: any, createdByName: string }) {
    return knex(API_KEY_TABLE).insert({
      key_prefix: data.prefix,
      key_hash: data.hash,
      name: data.name,
      created_by: data.createdBy || null,
      created_by_name: data.createdByName || null,
      expires_at: knex.raw('DATE_ADD(NOW(), INTERVAL ? DAY)', [data.days])
    }).debug(false);   // Knex ต่อ request ของ app เปิด debug ไว้ ไม่ให้ hash ของ key ไปอยู่ใน docker logs
  }

  getById(knex: Knex, id: number) {
    return knex(API_KEY_TABLE)
      .select('api_key_id', 'key_prefix', 'name', 'created_at', 'expires_at', 'revoked_at')
      .where('api_key_id', id)
      .limit(1);
  }

  revoke(knex: Knex, id: number, revokedBy: any) {
    return knex(API_KEY_TABLE)
      .update({ revoked_at: knex.raw('NOW()'), revoked_by: revokedBy || null })
      .where('api_key_id', id)
      .whereNull('revoked_at');
  }

  /** key ที่ยังใช้ได้ (ไม่ถูกยกเลิก ยังไม่หมดอายุ) */
  findActiveByHash(knex: Knex, hash: string) {
    return knex(API_KEY_TABLE)
      .select('api_key_id', 'key_prefix', 'expires_at')
      .where('key_hash', hash)
      .whereNull('revoked_at')
      .where('expires_at', '>', knex.raw('NOW()'))
      .limit(1);
  }

  touch(knex: Knex, id: number) {
    return knex(API_KEY_TABLE)
      .update({ last_used_at: knex.raw('NOW()') })
      .where('api_key_id', id);
  }
}
