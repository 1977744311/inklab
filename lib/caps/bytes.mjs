// bytes.mjs — 能力层收字节的唯一入口：调用方给什么字节形态，能力里存的永远是一份独立的 Uint8Array。

/**
 * Uint8Array / ArrayBuffer / 任意视图 / 0-255 整数数组 → 一份**独立**的 Uint8Array（总是拷贝：
 * 调用方之后改自己的缓冲区，不会牵动能力里存着的那份）。形状不认识就抛，`what` 写进文案
 * （例如「照片字节」「蓝牙特征值」）：装载期抛比用到时才抛容易定位得多。
 */
export function copyBytes(value, what) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (Array.isArray(value) && value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return Uint8Array.from(value);
  }
  throw new TypeError(`${what}必须是 Uint8Array / ArrayBuffer / TypedArray / 0-255 数组`);
}
