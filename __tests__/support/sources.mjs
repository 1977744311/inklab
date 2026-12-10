// 架构类测试共用的源码枚举：目录遍历、注释剥离。
// boundaries / architecture 等「扫描整个仓库」的测试都从这里取，避免各写一份遍历器后悄悄漂移。
// 本目录不在 `node --test "__tests__/*.test.mjs"` 的匹配范围内，只作为被 import 的支持代码。
import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const LOCAL_STATE = /(^|\/)(node_modules|\.git|\.engine|\.runs)(\/|$)|(^|\/)e2e\/report(\/|$)/;

/**
 * 本机状态与跑测产物：不属于仓库内容（依赖、git 元数据、引擎缓存、e2e 报告、matrix 输出）。
 * 与 .gitignore 里的同名条目一致（local-state.test.mjs 核对）；扫描仓库的测试都用它跳过这些目录，
 * 免得「跑过 e2e 的机器」和「干净 clone」得出不同结论。
 */
export const isLocalState = (path) => LOCAL_STATE.test(relative(ROOT, path).split(sep).join('/'));

/** 递归列出 dir 下所有文件；skip(绝对路径) 为真的目录或文件不进入。 */
export async function listFiles(dir, skip = () => false) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (skip(path)) continue;
    if (entry.isDirectory()) files.push(...await listFiles(path, skip));
    else files.push(path);
  }
  return files;
}

/** 递归列出 dir 下的 .mjs / .js 源码文件。 */
export async function listSources(dir, skip = () => false) {
  return (await listFiles(dir, skip)).filter((path) => /\.(mjs|js)$/.test(path));
}

/** 去掉块注释与行注释（保留 `http://` 这类字符串里的双斜杠），供按文本匹配的检查使用。 */
export const stripComments = (code) => code
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
