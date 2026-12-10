// adb.mjs — 真机层的 adb 传输：可执行文件在哪、怎么在设备上跑一段 shell、怎么列设备、只连着一副眼镜时选谁。
//
// 真机各模块（device-*）都经它碰 adb。每个函数都收一个 execute（默认 exec），测试里换成假的。

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** 真机层默认的外部命令执行器（adb 之外还有 aiui、unzip、swiftc）。 */
export const exec = promisify(execFile);

/** adb 可执行文件：环境变量 ADB 指定，缺省走 PATH。这是 ADB 环境变量唯一的读取点（eslint.config.mjs 守着）。 */
export const adbBinary = (env = process.env) => env.ADB || 'adb';

/** adb 的网络连接（无线调试）：序列号是 host:port。 */
export const isNetworkSerial = (serial) => /^[\w.-]+:\d+$/.test(String(serial || ''));

/** 设备序列号（`adb -s` 的参数）能写哪些字符：字母、数字与 . _ : -，1–128 个字符；不是这个文法的一律不往 adb 命令里放。 */
export const isAdbSerial = (value) => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);

/** 在设备上跑一段 sh 脚本，返回 stdout。脚本作为一个参数传给 adb shell，由设备端 sh 解析。 */
export async function adbShell(execute, serial, script, { timeout = 15000, adb = adbBinary() } = {}) {
  const { stdout } = await execute(adb, ['-s', serial, 'shell', script], { timeout, maxBuffer: 16 * 1024 * 1024 });
  return String(stdout);
}

/** 截一张设备屏幕：adb 给的原始 PNG 字节，一个像素都不改。 */
export async function adbScreencap(execute, serial) {
  const { stdout } = await execute(adbBinary(), ['-s', serial, 'exec-out', 'screencap', '-p'],
    { encoding: 'buffer', timeout: 10000, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export function parseAdbDevices(stdout) {
  return String(stdout).split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('List of devices') && !line.startsWith('*'))
    .map((line) => {
      const [serial, state, ...fields] = line.split(/\s+/);
      return { serial, state, ...Object.fromEntries(fields.filter((p) => p.includes(':')).map((p) => p.split(/:(.*)/s).slice(0, 2))) };
    }).filter((d) => d.serial && d.state);
}

/** `adb devices -l` 的全部设备，含未授权、离线的（挑哪些能用是调用方的事）。 */
export async function listAdbDevices(execute = exec) {
  const { stdout } = await execute(adbBinary(), ['devices', '-l'], { timeout: 10000, maxBuffer: 1024 * 1024 });
  return parseAdbDevices(stdout);
}

/**
 * 只有一台眼镜时该用哪个序列号。无线调试开着又插着线，adb devices 里同一台会出现两行（USB 和 host:port）：
 * 把网络那行按 ro.serialno 对回去，确认是同一台就用网络连接（录制中途拔线也不断）。
 * @returns {Promise<string|null>} 多台不同的设备时为 null。
 */
export async function soleDeviceSerial(ready, { execute = exec } = {}) {
  if (ready.length === 1) return ready[0].serial;
  const network = ready.filter((d) => isNetworkSerial(d.serial));
  if (!network.length) return null;
  const ids = new Set();
  for (const d of ready) {
    if (!isNetworkSerial(d.serial)) { ids.add(d.serial); continue; }
    const id = (await adbShell(execute, d.serial, 'getprop ro.serialno', { timeout: 5000 }).catch(() => '')).trim();
    ids.add(id || d.serial);
  }
  return ids.size === 1 ? network[0].serial : null;
}
