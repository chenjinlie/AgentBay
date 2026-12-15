import assert from 'node:assert/strict';
import test from 'node:test';
import { protectKey, unprotectKey } from '../dist/vault.js';

test('the key vault rejects empty or invalid data without echoing credentials', async () => {
  await assert.rejects(protectKey(''), /密钥为空/);
  await assert.rejects(unprotectKey('sk-private-example'), /密钥密文格式无效/);
});

test('DPAPI vault round-trips a credential and rejects damaged ciphertext', async () => {
  const key = 'fixture-测试-$"\'&|`';
  if (process.platform !== 'win32') {
    await assert.rejects(protectKey(key), /Windows/);
    await assert.rejects(unprotectKey('dGVzdA=='), /Windows/);
    return;
  }
  const sealed = await protectKey(key);
  assert.ok(!sealed.includes(key));
  assert.notEqual(sealed, Buffer.from(key).toString('base64'));
  assert.equal(await unprotectKey(sealed), key);
  const damaged = Buffer.from(sealed, 'base64');
  damaged[damaged.length - 1] ^= 1;
  await assert.rejects(unprotectKey(damaged.toString('base64')), /Windows 密钥处理失败/);
});
