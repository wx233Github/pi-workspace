import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { z } from 'zod';

const KEY_BYTES = 32;
const SALT_BYTES = 16;
const SCRYPT_OPTIONS = { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 * 1024 };

/** 凭据文件记录的唯一正则：写入拼接与读取校验共用，避免两套格式定义漂移。 */
const RECORD_PATTERN = /^scrypt-v1:([a-f0-9]{32}):([a-f0-9]{64})\n$/;

/** 凭据文件记录校验：格式为 `scrypt-v1:<32 位小写十六进制盐>:<64 位小写十六进制摘要>\n`，末尾换行属于格式的一部分。 */
const CredentialRecordSchema = z.string().regex(RECORD_PATTERN, 'Invalid administrator credential record');

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, SCRYPT_OPTIONS, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

/** 在指定路径新建管理员凭据文件；文件已存在或密码不合规时抛出错误。 */
export async function initializeAdminCredentials(path: string, password: string): Promise<void> {
  if (password.length < 12 || password.length > 1024) {
    throw new Error('Administrator password must be 12–1024 characters');
  }
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt);
  // 写出前用同一 schema 校验，保证写入方与读取方的格式判定永远一致。
  const record = CredentialRecordSchema.parse(`scrypt-v1:${salt.toString('hex')}:${key.toString('hex')}\n`);
  await writeFile(path, record, { flag: 'wx', mode: 0o600 });
}

/** 从私有普通文件加载校验器；文件缺失、格式或权限异常时抛出错误。 */
export async function loadAdminPasswordVerifier(path: string): Promise<(candidate: string) => Promise<boolean>> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 128) {
      throw new Error('Invalid administrator credential file');
    }
    const record = CredentialRecordSchema.safeParse(await file.readFile('utf8'));
    if (!record.success) throw new Error('Invalid administrator credential file');
    // 校验已由 schema 完成，这里仅从同一正则提取盐与摘要，不再做第二次格式判定。
    const groups = RECORD_PATTERN.exec(record.data);
    if (!groups) throw new Error('Invalid administrator credential file');
    const salt = Buffer.from(groups[1], 'hex');
    const key = Buffer.from(groups[2], 'hex');
    return async (candidate) => candidate.length > 0 && candidate.length <= 1024
      && timingSafeEqual(await derive(candidate, salt), key);
  } finally {
    await file.close();
  }
}
