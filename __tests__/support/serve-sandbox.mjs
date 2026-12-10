// 起 serve 的测试沙箱。
//
// serve 读「自己所在仓库」的 runtimes.lock.json、llm.local.json 和引擎缓存（每个人的本机状态），
// 测试不能依赖它们。所以把要用的目录复制到临时目录，在副本里配自己的清单、引擎缓存与 llm.local.json，
// 再从副本动态 import serve——serve 的 ROOT 随之是那份副本。
// 引擎缓存目录起服务时从 INKLAB_ENGINE_DIR 读：这里固定成只放 cached 里那些 lane 的目录。
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 清单里的一条 lane。 */
export const laneRow = (id, extra = {}) => ({
  id, label: id, channel: 'custom', engineVersion: '9.9.9',
  glueSha256: 'a'.repeat(64), wasmSha256: 'b'.repeat(64), ...extra,
});

/**
 * @param {object} [opts]
 * @param {string[]} [opts.copy]   从仓库复制进副本的顶层目录（serve 自己需要 lib；要测宿主页面再加 host、scenarios）
 * @param {string[]} [opts.cached] 引擎缓存里「已取」的 lane id；清单默认就列这些
 */
export async function createServeSandbox({ copy = ['lib'], cached = ['stub'] } = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'inklab-serve-'));
  const tool = join(scratch, 'tool');
  for (const dir of copy) {
    await cp(new URL(`../../${dir}`, import.meta.url), join(tool, dir), { recursive: true });
  }

  // 假引擎缓存：lane 的两个产物文件都在，它就算「已取」。
  const engineDir = join(scratch, 'engine');
  for (const id of cached) {
    await mkdir(join(engineDir, 'runtimes', id), { recursive: true });
    await writeFile(join(engineDir, 'runtimes', id, 'ink-glue.js'), '// stub');
    await writeFile(join(engineDir, 'runtimes', id, 'engine.wasm'), 'stub');
  }
  const previousEngineDir = process.env.INKLAB_ENGINE_DIR;
  process.env.INKLAB_ENGINE_DIR = engineDir;

  const appDir = join(scratch, 'app');
  await mkdir(appDir);
  await writeFile(join(appDir, 'app.json'), JSON.stringify({ appId: 'serve-sandbox' }));

  const sandbox = {
    scratch,
    tool,
    appDir,
    /** 副本里的 serve.mjs 的导出。 */
    serve: null,
    /** 写清单（每次起服务时才读）。 */
    writeLock: (rows) => writeFile(join(tool, 'runtimes.lock.json'), JSON.stringify(rows)),
    /** 写 llm.local.json（每次起服务时才读）。 */
    writeLlmConfig: (config) => writeFile(join(tool, 'llm.local.json'), JSON.stringify(config)),
    async cleanup() {
      if (previousEngineDir === undefined) delete process.env.INKLAB_ENGINE_DIR;
      else process.env.INKLAB_ENGINE_DIR = previousEngineDir;
      await rm(scratch, { recursive: true, force: true });
    },
  };
  await sandbox.writeLock(cached.map((id) => laneRow(id)));
  sandbox.serve = await import(pathToFileURL(join(tool, 'lib/node/serve.mjs')).href);
  return sandbox;
}
