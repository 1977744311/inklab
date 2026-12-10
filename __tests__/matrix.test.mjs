import test from 'node:test';
import assert from 'node:assert/strict';

import { parseMatrixArgs, conformanceTable, visualDiffs, e2eChildArgs, e2eChildEnv } from '../lib/node/matrix.mjs';
import { shouldCheck } from '../lib/node/engine-update.mjs';
import { parseE2eArgs } from '../lib/node/e2e.mjs';

test('矩阵参数支持多 runtime、多场景与全光照', () => {
  const opts = parseMatrixArgs([
    'apps/x', '--runtime', 'stable,daily', '--runtime', 'stable',
    '--scenario', 'a,b', '--all-lighting', '--out', '/tmp/out', '--video',
  ]);
  assert.equal(opts.input, 'apps/x');
  assert.deepEqual(opts.runtimes, ['stable', 'daily']);
  assert.deepEqual(opts.scenarios, ['a', 'b']);
  assert.equal(opts.allLighting, true);
  assert.equal(opts.video, true);
});

test('矩阵交给 e2e 子进程的命令行：e2e 的参数解析原样认得，预览口径固定 optical', () => {
  const cell = { input: 'apps/x', runtimeId: 'rt-1', lighting: 'night-low-light', reportDir: '/tmp/out/rt-1@night-low-light' };

  const plain = e2eChildArgs(cell, parseMatrixArgs(['apps/x']));
  assert.deepEqual(plain, [
    'apps/x', '--runtime', 'rt-1', '--preview', 'optical', '--lighting', 'night-low-light',
    '--report-dir', '/tmp/out/rt-1@night-low-light', '--no-video',
  ]);
  const parsed = parseE2eArgs(plain);
  assert.equal(parsed.appDir, 'apps/x');
  assert.equal(parsed.runtime, 'rt-1');
  assert.equal(parsed.preview, 'optical');
  assert.equal(parsed.lighting, 'night-low-light');
  assert.equal(parsed.reportDir, '/tmp/out/rt-1@night-low-light');
  assert.equal(parsed.video, false);
  assert.equal(parsed.netGuard, true);
  assert.deepEqual(parsed.scenarios, []);

  const full = parseE2eArgs(e2eChildArgs(cell, parseMatrixArgs([
    'apps/x', '--scenario', 'a,b', '--video', '--llm', 'replay', '--cassette', 'e2e/c.json', '--no-netguard',
  ])));
  assert.equal(full.video, true, '--video 要把子进程默认开着的录屏留着');
  assert.deepEqual(full.scenarios, ['a', 'b']);
  assert.equal(full.llm, 'replay');
  assert.equal(full.cassette, 'e2e/c.json');
  assert.equal(full.netGuard, false);
});

test('矩阵起的 e2e 子进程不再检查新引擎：它的环境让 shouldCheck 判「不查」，其余照样继承', () => {
  const env = e2eChildEnv({ PATH: '/usr/bin', INKLAB_UPDATE: 'force' });
  assert.equal(shouldCheck({ env, now: 0, checkedAt: 0 }), false, '连 INKLAB_UPDATE=force 也压得住');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(shouldCheck({ env: { PATH: '/usr/bin' }, now: 0, checkedAt: 0 }), true, '对照：不经 e2eChildEnv 的环境照常会查');
});

test('conformance 表按 feature 对齐 lane，未观测不冒充 unsupported', () => {
  const table = conformanceTable([
    { id: 'stable@dark', conformance: [{ feature: 'battery', status: 'unsupported' }] },
    { id: 'daily@dark', conformance: [{ feature: 'battery', status: 'supported' }, { feature: 'opfs', status: 'contract-drift' }] },
  ]);
  assert.deepEqual(table, [
    { feature: 'battery', values: { 'stable@dark': 'unsupported', 'daily@dark': 'supported' } },
    { feature: 'opfs', values: { 'stable@dark': 'not-observed', 'daily@dark': 'contract-drift' } },
  ]);
});

test('视觉差分按同光照/场景/截图名分组，以 PNG 哈希判 same 或 visual-changed', () => {
  const rows = visualDiffs([
    { id: 'a', runtime: 'a', lighting: 'dark', shots: [{ scenario: 's', name: 'x.png', sha256: '1', bytes: 1 }] },
    { id: 'b', runtime: 'b', lighting: 'dark', shots: [{ scenario: 's', name: 'x.png', sha256: '2', bytes: 1 }] },
    { id: 'c', runtime: 'c', lighting: 'night', shots: [{ scenario: 's', name: 'x.png', sha256: '1', bytes: 1 }] },
  ]);
  assert.equal(rows.find((r) => r.lighting === 'dark').status, 'visual-changed');
  assert.equal(rows.find((r) => r.lighting === 'night').status, 'same');
});
