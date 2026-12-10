// 本机状态——引擎缓存目录、runtimes.lock.json 清单、llm.local.json、matrix 输出：放在哪、git 怎么躲开它们。
// 每个人取到的引擎、选用的引擎、填的密钥都不一样，所以这些都不入库；
// 一旦 .gitignore 漏了一行，一次 git add -A 就会把 Rokid 的二进制、个人清单和密钥配置提交进仓库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LLM_LOCAL_CONFIG_PATH, RUNS_DIR, RUNTIMES_LOCK_PATH, engineCacheDirectory } from '../lib/node/paths.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

test('引擎缓存目录默认是项目根的 .engine/，不受 XDG_CACHE_HOME 影响；INKLAB_ENGINE_DIR 可以改到别处', () => {
  assert.equal(engineCacheDirectory({}), join(ROOT, '.engine'));
  assert.equal(engineCacheDirectory({ XDG_CACHE_HOME: '/somewhere/cache' }), join(ROOT, '.engine'));
  assert.equal(engineCacheDirectory({ INKLAB_ENGINE_DIR: '/somewhere/else' }), '/somewhere/else');
  assert.equal(engineCacheDirectory({ INKLAB_ENGINE_DIR: 'relative/dir' }), resolve('relative/dir'), '相对路径按 cwd 解析');
});

test('.gitignore 同时挡住清单、引擎缓存与跑测产物', async () => {
  const lines = (await readFile(join(ROOT, '.gitignore'), 'utf8')).split('\n').map((line) => line.trim());
  assert.ok(lines.includes('/.engine/'), '漏了 /.engine/：引擎二进制会被 git add -A 带进仓库');
  assert.ok(lines.includes('/runtimes.lock.json'), '漏了 /runtimes.lock.json：个人清单会被提交');
  assert.ok(lines.includes('**/e2e/report/'), '漏了 **/e2e/report/：截图、录屏会被提交（也是 isLocalState 跳过的目录）');
  assert.ok(lines.includes('.runs/'), '漏了 .runs/：matrix 输出会被提交（也是 isLocalState 跳过的目录）');
});

test('paths.mjs 里定义的每一处本机状态，git 都认为是被忽略的', (t) => {
  const places = {
    RUNTIMES_LOCK_PATH,
    LLM_LOCAL_CONFIG_PATH,
    'RUNS_DIR 下的报告': join(RUNS_DIR, 'matrix-x', 'report.json'),
    '引擎缓存里的 lane': join(engineCacheDirectory({}), 'runtimes', 'a', 'engine.wasm'),
  };
  const ignored = (path) => spawnSync('git', ['check-ignore', '-q', path], { cwd: ROOT }).status;
  if (![0, 1].includes(ignored(RUNTIMES_LOCK_PATH))) { t.skip('不在 git 检出里（或没有 git），核对不了 .gitignore'); return; }
  for (const [name, path] of Object.entries(places)) {
    assert.equal(ignored(path), 0, `${name}（${path}）没被 .gitignore 挡住：git add -A 会把它提交进仓库`);
  }
});
