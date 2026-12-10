// engine-store.mjs — 本机引擎仓：runtimes.lock.json 清单的读写，以及一条 lane 在缓存目录里长什么样。
//
// 引擎二进制与清单都是本机状态（位置见 paths.mjs，不入库、不进 npm 包）。清单是一个 lane 数组，
// 每条 lane 的 glue 与 wasm 放在 <缓存根>/<lane.cacheDir>/ 下，文件名见 runtime-lock.mjs 的 LANE_FILES
// （宿主页面也按这两个名字取）。读写清单、判断 lane 在不在、校验或写入 lane 的文件，都经过这里，
// 目录布局和文件名不在别处重复。

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { LANE_FILES, normalizeRuntimeRegistry } from '../runtime-lock.mjs';
import { RUNTIMES_LOCK_PATH, engineCacheDirectory } from './paths.mjs';

/**
 * 读 runtimes.lock.json。文件不存在是正常状态（全新 clone 还没跑过 npm run engine），按空清单返回；
 * 存在但不是合法 JSON 要明说，别让手写时漏的一个逗号变成“没有运行时”。
 */
export async function readRuntimeLock(path = RUNTIMES_LOCK_PATH) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} 不是合法的 JSON：${error.message}`, { cause: error });
  }
}

/** 读清单并规整成注册表（校验每条 lane、拒绝重复 id）。全新 clone 没有清单：默认报错，只有要往空清单追加的调用方传 allowEmpty。 */
export async function readRuntimeRegistry({ allowEmpty = false } = {}) {
  return normalizeRuntimeRegistry(await readRuntimeLock(), { allowEmpty });
}

/** 先写临时文件再改名：中途被打断也不会留下写了一半的清单。 */
export async function writeRuntimeLock(rows, path = RUNTIMES_LOCK_PATH) {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(rows, null, 2)}\n`);
  await rename(tmp, path);
}

/** lane 的缓存目录（绝对路径）。cacheDir 来自可手写的清单，不许借 ../ 或绝对路径跑出缓存根。 */
export function laneRoot(runtime, cacheRoot = engineCacheDirectory()) {
  const base = resolve(cacheRoot);
  const root = resolve(base, runtime.cacheDir);
  if (!(root === base || root.startsWith(base + sep))) {
    throw new Error(`运行时 ${runtime.id} 的 cacheDir 越出引擎缓存目录：${runtime.cacheDir}`);
  }
  return root;
}

/** glue 与 wasm 两个文件都在。只看在不在，不校验内容（要校验用 verifyLane）。 */
export async function laneIsCached(root) {
  const present = await Promise.all(Object.values(LANE_FILES).map((file) => stat(join(root, file)).then(() => true, () => false)));
  return present.every(Boolean);
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** 缓存里的文件必须与清单锁定的哈希一致：缺文件或哈希不符就抛。 */
export async function verifyLane(runtime, root) {
  for (const [file, want] of [[LANE_FILES.glue, runtime.glueSha256], [LANE_FILES.wasm, runtime.wasmSha256]]) {
    const path = join(root, file);
    try { await stat(path); } catch { throw new Error(`${runtime.id} 缺 ${file}`); }
    const got = sha256(await readFile(path));
    if (got !== want) throw new Error(`${runtime.id}/${file} 哈希不符（lock ${want}，盘上 ${got}）`);
  }
}

/** 把 glue 与 wasm 写进 lane 目录（目录不存在就建）。 */
export async function writeLaneFiles(root, glue, wasm) {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, LANE_FILES.glue), glue);
  await writeFile(join(root, LANE_FILES.wasm), wasm);
}
