// device-ocr.mjs — 真机截图里的文字识别：macOS Vision（device-ocr.swift 第一次用时现场编译，二进制按源码哈希缓存在临时目录）。
// 其他系统直接说明不可用，原图照样保存；识别失败也只返回「不可用 + 原因」，不抛。

import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from './adb.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export function createVisionOcr({ execute = exec, platform = process.platform } = {}) {
  let compiler = null;
  async function prepare() {
    if (platform !== 'darwin') return { available: false, reason: '自动 OCR 当前需要 macOS Vision；原图仍可保存并人工复核' };
    if (!compiler) compiler = (async () => {
      const source = join(HERE, 'device-ocr.swift');
      const digest = createHash('sha256').update(await readFile(source)).digest('hex').slice(0, 16);
      const binary = join(tmpdir(), `inklab-vision-${digest}`);
      try { await access(binary); }
      catch { await execute('xcrun', ['swiftc', source, '-O', '-o', binary], { timeout: 120000, maxBuffer: 1024 * 1024 }); }
      return { available: true, binary };
    })().catch((err) => ({ available: false, reason: `Vision OCR 编译不可用：${err.message}` }));
    return compiler;
  }
  return {
    async status() { const { binary: _binary, ...status } = await prepare(); return status; },
    async read(path) {
      const status = await prepare();
      if (!status.available) return { status: 'unavailable', reason: status.reason };
      try {
        const { stdout } = await execute(status.binary, [path], { timeout: 30000, maxBuffer: 1024 * 1024 });
        return JSON.parse(stdout);
      } catch (err) { return { status: 'unavailable', reason: `OCR 失败：${err.message}` }; }
    },
  };
}
