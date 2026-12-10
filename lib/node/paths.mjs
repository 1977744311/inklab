// paths.mjs — 安装根与本机状态放在哪。
//
// 本机状态（引擎缓存、runtimes.lock.json 清单、llm.local.json、matrix 默认输出）不入库、不进 npm 包，
// 位置只在这里定义；local-state.test.mjs 核对它们都被 .gitignore 挡住。
// 根目录按本文件自己的位置推、不看 cwd：单测把 lib/ 复制到临时目录再 import，那份副本就是它自己的根。

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 本机引擎清单：一个 lane 数组，只有 inklab-engine 写（读写见 engine-store.mjs）。 */
export const RUNTIMES_LOCK_PATH = join(ROOT, 'runtimes.lock.json');

/** 本机 LLM 配置档（端点、密钥文件路径、requestDefaults），环境变量优先于它。 */
export const LLM_LOCAL_CONFIG_PATH = join(ROOT, 'llm.local.json');

/** inklab-matrix 默认把每次的报告放在这里。 */
export const RUNS_DIR = join(ROOT, '.runs');

/** 引擎二进制的缓存根：默认是项目根的 .engine/，INKLAB_ENGINE_DIR 可改到别处（相对路径按 cwd 解析）。 */
export function engineCacheDirectory(env = process.env) {
  return resolve(env.INKLAB_ENGINE_DIR || join(ROOT, '.engine'));
}
