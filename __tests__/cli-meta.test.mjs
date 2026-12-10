import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handleMeta, USAGE, VERSION } from '../lib/node/cli-meta.mjs';
import { LLM_MODES } from '../lib/caps/llm.mjs';
import { PREVIEW_MODES } from '../lib/lighting.mjs';
import { IMU_MODES } from '../lib/node/imu-build.mjs';

test('every declared command has a usage line written as a command, not an npm script', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const name of Object.keys(pkg.bin)) {
    assert.ok(USAGE[name], `missing usage for ${name}`);
    assert.match(USAGE[name], new RegExp(`^用法: ${name} `));
    assert.doesNotMatch(USAGE[name], /npm (run|start)/);
  }
  assert.equal(VERSION, pkg.version);
});

test('usage lines spell out the same value lists the parsers accept', () => {
  assert.ok(USAGE['inklab-e2e'].includes(`[--llm ${LLM_MODES.join('|')}]`));
  assert.ok(USAGE['inklab-e2e'].includes(`[--preview ${PREVIEW_MODES.map((mode) => mode.id).join('|')}]`));
  // live 只在工作台里用：命令行传 --imu live 会被专门的报错挡下，所以用法串里不写它。
  assert.ok(USAGE['inklab-device'].includes(`[--imu ${IMU_MODES.filter((mode) => mode !== 'live').join('|')}]`));
});

test('--help and --version are handled before the command runs', () => {
  const lines = [];
  const log = line => lines.push(line);
  assert.equal(handleMeta('inklab-e2e', ['--version'], { log }), true);
  assert.equal(handleMeta('inklab-e2e', ['-h'], { log }), true);
  assert.equal(handleMeta('inklab-e2e', ['some/app', '--scenario', 'x'], { log }), false);
  assert.deepEqual(lines, [VERSION, USAGE['inklab-e2e']]);
});
