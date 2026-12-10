// 能力层收字节的唯一入口（lib/caps/bytes.mjs）：什么形态进来都得到一份与来源不共享内存的 Uint8Array，
// 认不出的形状带着调用方给的名字抛。照片与蓝牙特征值各自的接线在 caps-media / caps-bluetooth 测试里。
import test from 'node:test';
import assert from 'node:assert/strict';

import { copyBytes } from '../lib/caps/bytes.mjs';

const u16 = new Uint16Array([0x0201, 0x0403]);

/** 每项：来源、期望的字节。视图类来源的字节范围是它自己的 byteOffset/byteLength，不是整块缓冲区。 */
const SHAPES = {
  Uint8Array: { input: Uint8Array.from([1, 2, 3]), bytes: [1, 2, 3] },
  ArrayBuffer: { input: Uint8Array.from([1, 2, 3]).buffer, bytes: [1, 2, 3] },
  'Buffer（Uint8Array 子类）': { input: Buffer.from([1, 2, 3]), bytes: [1, 2, 3] },
  '带偏移的 Uint8Array 视图': { input: new Uint8Array(Uint8Array.from([9, 1, 2, 3, 9]).buffer, 1, 3), bytes: [1, 2, 3] },
  '多字节元素的视图（按字节算，不按元素个数）': { input: u16, bytes: [...new Uint8Array(u16.buffer)] },
  '带偏移的 DataView': { input: new DataView(Uint8Array.from([9, 1, 2, 3, 9]).buffer, 1, 3), bytes: [1, 2, 3] },
  整数数组: { input: [1, 2, 3], bytes: [1, 2, 3] },
  空数组: { input: [], bytes: [] },
};

for (const [shape, { input, bytes }] of Object.entries(SHAPES)) {
  test(`copyBytes：${shape} → 内容相同的普通 Uint8Array`, () => {
    const copy = copyBytes(input, '测试字节');
    assert.equal(copy.constructor, Uint8Array, '出的是普通 Uint8Array，不是 Buffer 之类的子类');
    assert.deepEqual([...copy], bytes);
    assert.equal(copy.byteOffset, 0, '独立的一份：从自己缓冲区的头开始');
    assert.equal(copy.buffer.byteLength, bytes.length, '缓冲区不带多余的字节');
  });
}

test('copyBytes：来源之后被改写，拷出来的那份不跟着变；反过来也一样', () => {
  for (const [shape, { input, bytes }] of Object.entries(SHAPES)) {
    const memory = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : input instanceof ArrayBuffer ? new Uint8Array(input) : null;
    if (!memory) continue; // 整数数组本来就没有可共享的内存
    const copy = copyBytes(input, '测试字节');
    memory.fill(0xee);
    assert.deepEqual([...copy], bytes, `${shape}：改来源不该牵动拷贝`);
    copy.fill(0x11);
    assert.ok(memory.every((n) => n === 0xee), `${shape}：改拷贝不该牵动来源`);
  }
});

test('copyBytes：认不出的形状抛 TypeError，文案以调用方给的名字开头（装载期就该响亮）', () => {
  const junk = ['abc', null, undefined, {}, 5, [256], [-1], [1.5], [1, 'a'], [1, 2, 300], new Set([1])];
  for (const value of junk) {
    assert.throws(
      () => copyBytes(value, '测试字节'),
      (error) => error instanceof TypeError && /^测试字节必须是 Uint8Array \/ ArrayBuffer \/ TypedArray \/ 0-255 数组$/.test(error.message),
      `${JSON.stringify(value) ?? String(value)} 应当被拒`,
    );
  }
});
