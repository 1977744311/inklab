import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVisionOcr } from '../lib/node/device-ocr.mjs';

/** 编译产物放在 tmpdir() 下：测试里换成空目录，不受本机上次编译留下的二进制影响。 */
async function withTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'inklab-ocr-'));
  const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  Object.assign(process.env, { TMPDIR: dir, TMP: dir, TEMP: dir });
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('非 macOS：直接说明不可用，不去编译也不执行任何命令', async () => {
  const calls = [];
  const ocr = createVisionOcr({ platform: 'linux', execute: async (...args) => { calls.push(args); return { stdout: '' }; } });
  const status = await ocr.status();
  assert.equal(status.available, false);
  assert.match(status.reason, /macOS Vision/);
  assert.deepEqual(await ocr.read('/tmp/a.png'), { status: 'unavailable', reason: status.reason });
  assert.deepEqual(calls, []);
});

test('macOS：第一次用时编译一次，之后都走编译出的二进制；status 不泄露二进制路径', async (t) => {
  const dir = await withTempDir(t);
  const calls = [];
  const execute = async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: file === 'xcrun' ? '' : JSON.stringify({ status: 'available', text: '完成3组' }) };
  };
  const ocr = createVisionOcr({ platform: 'darwin', execute });
  assert.deepEqual(await ocr.status(), { available: true });
  assert.deepEqual(await ocr.status(), { available: true });
  assert.deepEqual(await ocr.read('/tmp/a.png'), { status: 'available', text: '完成3组' });
  await ocr.read('/tmp/b.png');
  const compiles = calls.filter((c) => c.file === 'xcrun');
  assert.equal(compiles.length, 1, '编译只做一次');
  assert.deepEqual(compiles[0].args.slice(0, 2), ['swiftc', compiles[0].args[1]]);
  assert.match(compiles[0].args[1], /device-ocr\.swift$/);
  const binary = compiles[0].args.at(-1);
  const source = await readFile(new URL('../lib/node/device-ocr.swift', import.meta.url));
  assert.equal(binary, join(dir, `inklab-vision-${createHash('sha256').update(source).digest('hex').slice(0, 16)}`),
    '二进制按源码哈希命名、放在临时目录：源码一改就重新编译，不会沿用旧二进制');
  assert.deepEqual(calls.filter((c) => c.file !== 'xcrun').map((c) => [c.file, c.args]), [[binary, ['/tmp/a.png']], [binary, ['/tmp/b.png']]]);
});

test('编译失败：状态与读图都报不可用并带原因，且不再重试', async (t) => {
  await withTempDir(t);
  let compiles = 0;
  const execute = async () => { compiles += 1; throw new Error('no swift toolchain'); };
  const ocr = createVisionOcr({ platform: 'darwin', execute });
  const status = await ocr.status();
  assert.equal(status.available, false);
  assert.match(status.reason, /Vision OCR 编译不可用：no swift toolchain/);
  assert.deepEqual(await ocr.read('/tmp/a.png'), { status: 'unavailable', reason: status.reason });
  assert.equal(compiles, 1);
});

test('读图失败（命令出错或输出不是 JSON）：报不可用，不抛', async (t) => {
  await withTempDir(t);
  let reply = () => { throw new Error('timeout'); };
  const execute = async (file) => (file === 'xcrun' ? { stdout: '' } : { stdout: reply() });
  const ocr = createVisionOcr({ platform: 'darwin', execute });
  const failed = await ocr.read('/tmp/a.png');
  assert.equal(failed.status, 'unavailable');
  assert.match(failed.reason, /OCR 失败：timeout/);
  reply = () => 'not json';
  const garbled = await ocr.read('/tmp/a.png');
  assert.equal(garbled.status, 'unavailable');
  assert.match(garbled.reason, /OCR 失败：/);
});
