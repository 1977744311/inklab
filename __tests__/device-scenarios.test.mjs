import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deviceScenarioSupport } from '../lib/node/device-driver.mjs';
import { loadDeviceScenarios, loadSimulatorScenarios, writeCompareReport } from '../lib/node/device-scenarios.mjs';

async function tempApp(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('模拟器 .mjs 场景拿到真机：调用 build() 取步骤，/app/ 引入映射回应用目录；需要模拟器上下文的标出原因', async (t) => {
  const root = await tempApp(t, 'inklab-sim-scenes-');
  await mkdir(join(root, 'e2e/scenarios'), { recursive: true });
  await mkdir(join(root, 'e2e/support'), { recursive: true });
  await mkdir(join(root, 'e2e/device-scenarios'), { recursive: true });
  await writeFile(join(root, 'e2e/support/steps.mjs'), "export const nav = [{ press: 'ArrowDown' }, { wait: 100 }];\n");
  await writeFile(join(root, 'e2e/scenarios/menus.mjs'), "import { nav } from '/app/e2e/support/steps.mjs';\nexport default { id: 'menus', title: '菜单', build() { return [...nav, { activate: true }, { shot: { name: 'lobby' } }]; } };\n");
  await writeFile(join(root, 'e2e/scenarios/probe.mjs'), "export default { id: 'probe', build() { return [{ do: () => 1 }]; } };\n");
  await writeFile(join(root, 'e2e/scenarios/caps.mjs'), "export default { id: 'caps', build({ caps }) { return [caps]; } };\n");
  await writeFile(join(root, 'e2e/scenarios/dup.mjs'), "export default { id: 'dup', build() { return [{ wait: 1 }]; } };\n");
  await writeFile(join(root, 'e2e/device-scenarios/dup.json'), JSON.stringify({ id: 'dup', device: { steps: [{ shot: 'x' }] } }));
  const list = await loadDeviceScenarios(root);
  const byId = Object.fromEntries(list.map((s) => [s.id, s]));
  assert.equal(byId.dup.source, 'project-device', '同 id 时专门写的真机场景优先');
  assert.equal(byId.menus.source, 'project-simulator');
  assert.deepEqual(byId.menus.device.steps, [{ press: 'ArrowDown' }, { wait: 100 }, { activate: true }, { shot: 'lobby' }]);
  assert.equal(deviceScenarioSupport(byId.menus, {}).supported, true);
  assert.match(deviceScenarioSupport(byId.probe, {}).reasons[0], /do\/expect 函数不能在真机冒充观测/);
  assert.match(byId['invalid-caps.mjs'].error, /需要模拟器提供的上下文/);
});

test('真机场景 JSON：只认合法文件名；坏的整条标成 invalid-<文件> 并写明原因，好的照常列出', async (t) => {
  const root = await tempApp(t, 'inklab-device-scenes-');
  const dir = join(root, 'e2e/device-scenarios');
  await mkdir(dir, { recursive: true });
  const put = (name, body) => writeFile(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  await put('ok.json', { id: 'ok', title: '好的', device: { steps: [{ wait: 1 }] } });
  await put('bad-json.json', '{');
  await put('badid.json', { id: 'has space' });
  await put('noid.json', {});
  await put('dup-a.json', { id: 'same' });
  await put('dup-b.json', { id: 'same' });
  await put('huge.json', JSON.stringify({ id: 'huge', pad: 'x'.repeat(256 * 1024) }));
  await put('notes.txt', 'ignored');
  await put('has space.json', { id: 'spaced' });
  const list = await loadDeviceScenarios(root);
  assert.deepEqual(list.map((s) => s.id), ['invalid-bad-json.json', 'invalid-badid.json', 'same',
    'invalid-dup-b.json', 'invalid-huge.json', 'invalid-noid.json', 'ok'], '按文件名排序；文件名不合法的整个忽略');
  const byId = Object.fromEntries(list.map((s) => [s.id, s]));
  assert.deepEqual(byId.ok, { id: 'ok', title: '好的', device: { steps: [{ wait: 1 }] }, source: 'project-device', file: 'e2e/device-scenarios/ok.json' });
  assert.match(byId['invalid-bad-json.json'].error, /JSON|Unexpected|Expected/);
  assert.match(byId['invalid-badid.json'].error, /id 必须由字母、数字、点、下划线或连字符组成/);
  assert.match(byId['invalid-noid.json'].error, /id 必须由字母、数字、点、下划线或连字符组成/);
  assert.equal(byId['invalid-dup-b.json'].error, '重复场景 id');
  assert.equal(byId['invalid-huge.json'].error, '场景文件超过 256 KiB');
  assert.equal(byId['invalid-bad-json.json'].source, 'project-device');
  assert.equal(byId['invalid-bad-json.json'].title, 'bad-json.json');
});

test('没有场景目录、或工程里一个场景都没有：返回空列表，不抛', async (t) => {
  const root = await tempApp(t, 'inklab-no-scenes-');
  assert.deepEqual(await loadDeviceScenarios(root), []);
  assert.deepEqual(await loadSimulatorScenarios(root), []);
});

test('模拟器场景的装载边界：静态 steps、build 超时、返回不是数组、缺 id；文件名不合法的不看', async (t) => {
  const root = await tempApp(t, 'inklab-sim-edges-');
  const dir = join(root, 'e2e/scenarios');
  await mkdir(dir, { recursive: true });
  const put = (name, body) => writeFile(join(dir, name), body);
  await put('static.mjs', "export default { id: 'static', steps: [{ wait: 5 }, { shot: { name: 'a' } }] };\n");
  await put('slow.mjs', "export default { id: 'slow', build() { return new Promise(() => {}); } };\n");
  await put('object.mjs', "export default { id: 'object', build() { return { not: 'array' }; } };\n");
  await put('noid.mjs', 'export default { build() { return []; } };\n');
  await put('bad id.mjs', "export default { id: 'ignored', steps: [] };\n");
  const list = await loadSimulatorScenarios(root, { timeoutMs: 30 });
  assert.deepEqual(list.map((s) => s.id), ['invalid-noid.mjs', 'invalid-object.mjs', 'invalid-slow.mjs', 'static']);
  const byId = Object.fromEntries(list.map((s) => [s.id, s]));
  assert.deepEqual(byId.static.device.steps, [{ wait: 5 }, { shot: 'a' }]);
  assert.equal(byId.static.source, 'project-simulator');
  assert.equal(byId.static.file, 'e2e/scenarios/static.mjs');
  assert.match(byId['invalid-noid.mjs'].error, /缺少合法的 id/);
  assert.match(byId['invalid-object.mjs'].error, /没有返回步骤数组/);
  assert.match(byId['invalid-slow.mjs'].error, /build\(\) 超时/);
});

test('对照页：同名截图配对，模拟器优先用基线、没有再用最近报告，缺的列出来', async (t) => {
  const root = await tempApp(t, 'inklab-compare-');
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  await mkdir(join(root, 'e2e/baselines/menus'), { recursive: true });
  await mkdir(join(root, 'e2e/report/menus'), { recursive: true });
  await writeFile(join(root, 'e2e/baselines/menus/lobby.png'), png);
  await writeFile(join(root, 'e2e/report/menus/settings.png'), png);
  await writeFile(join(root, 'd1.png'), png);
  const shots = [{ name: 'lobby', file: join(root, 'd1.png') }, { name: 'settings', file: join(root, 'd1.png') }, { name: 'extra', file: join(root, 'd1.png') }];
  const result = await writeCompareReport({ appDir: root, scenarioId: 'menus', title: '菜单', shots, directory: root });
  assert.equal(result.pairs, 2);
  assert.deepEqual(result.missing, ['extra']);
  const html = await readFile(result.file, 'utf8');
  assert.equal(html.match(/data:image\/png;base64,/g).length, 5);
  assert.match(html, /模拟器没有这张图/);
});

test('对照页：同名截图取最后一张；标题与截图名里的标签字符被转义', async (t) => {
  const root = await tempApp(t, 'inklab-compare-escape-');
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  await writeFile(join(root, 'first.png'), png);
  await writeFile(join(root, 'last.png'), Buffer.concat([png, Buffer.from([1])]));
  const shots = [{ name: '<b>x</b>', file: join(root, 'first.png') }, { name: '<b>x</b>', file: join(root, 'last.png') }];
  const result = await writeCompareReport({ appDir: root, scenarioId: 'edge', title: 'A&B "q"', shots, directory: root });
  assert.equal(result.pairs, 0);
  assert.deepEqual(result.missing, ['<b>x</b>']);
  const html = await readFile(result.file, 'utf8');
  assert.match(html, /<title>A&amp;B &quot;q&quot; · 模拟器 vs 真机<\/title>/);
  assert.match(html, /<th>&lt;b&gt;x&lt;\/b&gt;<\/th>/);
  assert.equal(html.match(/data:image\/png;base64,/g).length, 1, '同名只剩一行（最后一张），模拟器那格没有图');
  assert.ok(html.includes(Buffer.concat([png, Buffer.from([1])]).toString('base64')), '用的是最后一张');
});

test('对照页：模拟器那边基线和最近报告都有时，用基线', async (t) => {
  const root = await tempApp(t, 'inklab-compare-priority-');
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const baseline = Buffer.concat([png, Buffer.from([1])]);
  const report = Buffer.concat([png, Buffer.from([2])]);
  await mkdir(join(root, 'e2e/baselines/menus'), { recursive: true });
  await mkdir(join(root, 'e2e/report/menus'), { recursive: true });
  await writeFile(join(root, 'e2e/baselines/menus/both.png'), baseline);
  await writeFile(join(root, 'e2e/report/menus/both.png'), report);
  await writeFile(join(root, 'device.png'), png);
  const result = await writeCompareReport({ appDir: root, scenarioId: 'menus', shots: [{ name: 'both', file: join(root, 'device.png') }], directory: root });
  const html = await readFile(result.file, 'utf8');
  assert.ok(html.includes(baseline.toString('base64')));
  assert.ok(!html.includes(report.toString('base64')));
});
