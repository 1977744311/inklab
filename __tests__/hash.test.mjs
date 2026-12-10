// 摘要的算法与编码是跨进程、跨版本的约定（锁目录名、存储前缀、报告字段）：用公开的标准向量钉死。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { md5Hex, sha256Hex } from '../lib/node/hash.mjs';

test('sha256：标准向量，小写十六进制', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('md5：标准向量，小写十六进制', () => {
  assert.equal(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
});

test('字符串按 UTF-8 编码，与同内容的字节结果一致', () => {
  const text = '中文 path/with spaces';
  assert.equal(sha256Hex(text), sha256Hex(Buffer.from(text, 'utf8')));
  assert.equal(md5Hex(text), md5Hex(new TextEncoder().encode(text)));
});
