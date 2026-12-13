import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { initializeAdminCredentials, loadAdminPasswordVerifier } from '../src/admin-credentials.ts';

test('管理员凭据私有保存，禁止覆盖和通过符号链接加载', async (t) => {
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(join(root, 'pi-admin-credentials-'));
  t.onTestFinished(async () => {
    assert.equal(dirname(await realpath(dir)), root);
    await rm(dir, { recursive: true });
  });
  const file = join(dir, 'admin');
  const password = 'fixture-password-123';
  await initializeAdminCredentials(file, password);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(!(await readFile(file, 'utf8')).includes(password));
  await assert.rejects(initializeAdminCredentials(file, 'replacement-password'), { code: 'EEXIST' });

  const verify = await loadAdminPasswordVerifier(file);
  assert.equal(await verify(password), true);
  assert.equal(await verify('wrong-password'), false);

  const alias = join(dir, 'alias');
  await symlink(file, alias);
  await assert.rejects(loadAdminPasswordVerifier(alias), { code: 'ELOOP' });
  await chmod(file, 0o644);
  await assert.rejects(loadAdminPasswordVerifier(file), /Invalid administrator credential file/);
});

test('凭据记录格式由同一 schema 把关，末尾换行与版本前缀不符均被拒', async (t) => {
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(join(root, 'pi-admin-record-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'admin');
  const password = '{{SECRET_rec0rdcheck9}}';
  await initializeAdminCredentials(file, password);
  const record = await readFile(file, 'utf8');
  assert.equal(await (await loadAdminPasswordVerifier(file))(password), true);

  // 缺末尾换行：格式的一部分缺失，必须拒绝。
  await writeFile(join(dir, 'no-newline'), record.replace(/\n$/, ''), { mode: 0o600 });
  await assert.rejects(loadAdminPasswordVerifier(join(dir, 'no-newline')), /Invalid administrator credential file/);

  // 版本前缀不符：schema 的单个正则同时守住前缀与长度。
  await writeFile(join(dir, 'v2'), record.replace('scrypt-v1:', 'scrypt-v2:'), { mode: 0o600 });
  await assert.rejects(loadAdminPasswordVerifier(join(dir, 'v2')), /Invalid administrator credential file/);
});
