// 本机引擎仓：清单怎么读写，一条 lane 在缓存目录里长什么样（放在哪、缺了什么、哈希对不对、怎么写）。
// 这些是 serve 起服务、inklab-engine 取引擎、matrix 与真机命令共同依赖的盘上约定。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  laneIsCached, laneRoot, readRuntimeLock, verifyLane, writeLaneFiles, writeRuntimeLock,
} from '../lib/node/engine-store.mjs';
import { LANE_FILES } from '../lib/runtime-lock.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const GLUE = Buffer.from('// glue\n');
const WASM = Buffer.from([0, 97, 115, 109]);
const lane = (cacheDir = 'runtimes/a') => ({ id: 'a', cacheDir, glueSha256: sha256(GLUE), wasmSha256: sha256(WASM) });

async function withTemp(run) {
  const dir = await mkdtemp(join(tmpdir(), 'inklab-engine-store-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('readRuntimeLock：文件不存在按空清单返回；合法 JSON 原样返回；坏 JSON 指名文件和原因', async () => {
  await withTemp(async (dir) => {
    const path = join(dir, 'runtimes.lock.json');
    assert.deepEqual(await readRuntimeLock(path), []);

    await writeFile(path, '[{"id":"a"}]');
    assert.deepEqual(await readRuntimeLock(path), [{ id: 'a' }]);

    await writeFile(path, '[{"id":"a"},]');
    await assert.rejects(readRuntimeLock(path), (error) => error.message.includes(path) && /不是合法的 JSON/.test(error.message));

    // 不是“文件不存在”的读取错误（这里：路径是个目录）不能被当成“没有清单”吞掉
    await assert.rejects(readRuntimeLock(dir), /EISDIR/);
  });
});

test('writeRuntimeLock：缩进 2 格、以换行结尾，读回来一样；不留临时文件', async () => {
  await withTemp(async (dir) => {
    const path = join(dir, 'runtimes.lock.json');
    const rows = [{ id: 'a', n: 1 }, { id: 'b', n: 2 }];
    await writeRuntimeLock(rows, path);
    assert.equal(await readFile(path, 'utf8'), `${JSON.stringify(rows, null, 2)}\n`);
    assert.deepEqual(await readRuntimeLock(path), rows);

    await writeRuntimeLock([{ id: 'c' }], path); // 覆盖写
    assert.deepEqual(await readRuntimeLock(path), [{ id: 'c' }]);
    assert.deepEqual(await readdir(dir), ['runtimes.lock.json']);
  });
});

test('laneRoot：落在缓存根之内；cacheDir 借 ../ 或绝对路径跑出缓存根就拒绝，并说是哪条 lane', () => {
  const cache = resolve('/cache/root');
  assert.equal(laneRoot(lane('runtimes/a'), cache), join(cache, 'runtimes/a'));
  assert.equal(laneRoot(lane('runtimes/../other'), cache), join(cache, 'other'), '还在缓存根里的 .. 不算越界');
  assert.equal(laneRoot(lane('.'), cache), cache);
  for (const escaping of ['../x', 'runtimes/../../x', '/etc', '../root-sibling']) {
    assert.throws(() => laneRoot(lane(escaping), cache), (error) => /运行时 a 的 cacheDir 越出引擎缓存目录/.test(error.message) && error.message.includes(escaping), escaping);
  }
  assert.throws(() => laneRoot(lane('../root2'), cache), /越出/, '前缀相同的兄弟目录也算越界');
});

test('一条 lane 在盘上就是 glue 与 wasm 两个文件：写进去、认得出缓存、校验过得去', async () => {
  await withTemp(async (dir) => {
    const root = join(dir, 'runtimes', 'a');
    assert.equal(await laneIsCached(root), false, '目录都不存在');

    await writeLaneFiles(root, GLUE, WASM);
    assert.deepEqual((await readdir(root)).sort(), Object.values(LANE_FILES).sort());
    assert.ok((await readFile(join(root, LANE_FILES.glue))).equals(GLUE));
    assert.ok((await readFile(join(root, LANE_FILES.wasm))).equals(WASM));
    assert.equal(await laneIsCached(root), true);
    await verifyLane(lane(), root);
  });
});

test('laneIsCached 缺任何一个文件都算没缓存；verifyLane 指名缺的文件，或哈希对不上的那个文件', async () => {
  await withTemp(async (dir) => {
    const root = join(dir, 'a');
    await mkdir(root, { recursive: true });
    await writeFile(join(root, LANE_FILES.glue), GLUE);
    assert.equal(await laneIsCached(root), false, '只有 glue');
    await assert.rejects(verifyLane(lane(), root), /^Error: a 缺 engine\.wasm$/);

    await writeFile(join(root, LANE_FILES.wasm), Buffer.from('tampered'));
    assert.equal(await laneIsCached(root), true, '只看在不在，不看内容');
    await assert.rejects(verifyLane(lane(), root), (error) => /^a\/engine\.wasm 哈希不符（lock [0-9a-f]{64}，盘上 [0-9a-f]{64}）$/.test(error.message));

    await rm(join(root, LANE_FILES.glue));
    await assert.rejects(verifyLane(lane(), root), /^Error: a 缺 ink-glue\.js$/, 'glue 先检查');
  });
});
