// serve 的纯逻辑（命令行参数、e2e 资产分拣、路径与 Host 校验）与内置场景。零浏览器、零网络、零真实等待。
// 热重载的攒批与忽略表在 serve-watch.test.mjs，LLM 配置与 Origin 白名单在 serve-llm.test.mjs，
// 这些模块接进 HTTP 之后的样子在 serve-{manifest,llm,watch,security}.test.mjs。
//
// 宿主页面本身（canvas/引擎/DOM）只能在真浏览器里验，那部分的证据在 docs/runtime-notes.md 与汇报里；
// 场景脚本的步骤形状与断言口径钉在这里：步骤写错了 driver 会当成失败，但失败原因得指得准。
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseArgs, isLoopbackHost, partitionAppFiles } from '../lib/node/serve.mjs';
import { safeJoin } from '../lib/node/serve-static.mjs';
import { createDriver } from '../lib/driver.mjs';
import { SCENARIOS } from '../scenarios/index.mjs';

// ── serve 的纯逻辑 ──────────────────────────────────────────────────────

test('命令行参数：端口与 --open', () => {
  assert.deepEqual(parseArgs(['apps/x', '--port', '9001', '--open', '--compare-with', 'dist/x.aix']), {
    port: 9001, open: true, compareWith: 'dist/x.aix', input: 'apps/x',
  });
  assert.deepEqual(parseArgs(['dist/x.aix']), {
    port: 8788, open: false, compareWith: null, input: 'dist/x.aix',
  });
});

test('发布包分拣不二次套源码排除表：VERSION 与包内开发物都保持发布真相', () => {
  const parts = partitionAppFiles(['app.json', 'app.js', 'VERSION', 'scripts/accident.js'], { published: true });
  assert.deepEqual(parts.manifest, ['VERSION', 'app.js', 'app.json', 'scripts/accident.js']);
});

test('目录穿越一律拒绝', () => {
  const root = '/tmp/inklab-root';
  assert.equal(safeJoin(root, '/pages/home/index.ink'), '/tmp/inklab-root/pages/home/index.ink');
  assert.equal(safeJoin(root, '/../../etc/passwd'), null);
  assert.equal(safeJoin(root, '/%2e%2e/%2e%2e/etc/passwd'), null, '百分号编码的 .. 同样要拦');
  assert.equal(safeJoin(root, '/%E0%A4%A'), null, '畸形的百分号编码当越界处理，不能抛');
  assert.equal(safeJoin(root, '/%'), null);
});

test('isLoopbackHost 只认回环名，前缀/后缀花样一律拒', () => {
  for (const ok of ['127.0.0.1:8788', 'localhost:8788', 'LOCALHOST:1', '127.0.0.1', 'localhost']) {
    assert.equal(isLoopbackHost(ok), true, ok);
  }
  for (const bad of [
    undefined, '', 'evil.example', 'evil.example:8788', '127.0.0.1.evil.example:8788',
    'localhost.evil.example', 'evil.example/127.0.0.1:8788', '127.0.0.1:abc', '127.0.0.2:8788', '0.0.0.0:8788',
  ]) {
    assert.equal(isLoopbackHost(bad), false, String(bad));
  }
});


test('e2e 资产分拣：场景只认顶层 .mjs（测试文件不算），且不进 bundle', () => {
  const parts = partitionAppFiles([
    'app.json', 'app.js', 'pages/home/index.ink',
    'e2e/scenarios/onboarding-goal.mjs',
    'e2e/scenarios/helper.test.mjs',          // 测试文件不是场景
    'e2e/scenarios/nested/deep.mjs',          // 只认顶层
    'e2e/__tests__/scenarios.test.mjs',
    'e2e/cassettes/default.json',
    'e2e/baselines/onboarding-goal/shot.png',
    'e2e/baselines/onboarding-goal/shot.json',
    'e2e/report/last-run.json',               // 报告不算资产
  ]);
  assert.deepEqual(parts.e2eScenarios, ['e2e/scenarios/onboarding-goal.mjs']);
  assert.deepEqual(parts.e2eCassettes, ['e2e/cassettes/default.json']);
  assert.deepEqual(parts.e2eBaselines, [
    'e2e/baselines/onboarding-goal/shot.json',
    'e2e/baselines/onboarding-goal/shot.png',
  ]);
  // e2e 整个目录都不该出现在引擎 bundle 里
  assert.ok(parts.manifest.every((p) => !p.startsWith('e2e/')), 'e2e/ 不能进 bundle');
  assert.ok(parts.manifest.includes('app.json'));
});

// ── 内置场景（通用冒烟；应用专属场景的测试在各工程 e2e/__tests__/ 下） ────

test('内置场景清单：id 唯一、字段齐、步骤形状合法', async () => {
  assert.ok(SCENARIOS.length >= 1, '至少要有一个内置场景');
  const ids = SCENARIOS.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, 'id 不能重复（宿主按 id 取）');

  const view = {
    dispatchInput() {}, dispatchVoiceWakeup() {},
    dispatchHostCapabilityEvent() {}, requestRender() {},
    isRunning: () => true,
  };
  const driver = createDriver({
    view, sleep: async () => {},
    screenshot: (name) => ({ name, dataUrl: 'data:image/png;base64,AA==' }),
  });
  const KINDS = ['press', 'pressMany', 'activate', 'back', 'wait', 'wake', 'shot', 'expect', 'do'];
  for (const s of SCENARIOS) {
    assert.ok(s.title && s.summary, `${s.id} 缺 title/summary`);
    const steps = s.build({ caps: {}, driver, view });
    assert.ok(Array.isArray(steps) && steps.length > 0, `${s.id} 的 build 要返回非空数组`);
    for (const [i, step] of steps.entries()) {
      const found = KINDS.filter((k) => k in step);
      assert.equal(found.length, 1, `${s.id} steps[${i}] 写了 ${found.length} 个动作`);
      assert.equal(typeof step.label, 'string', `${s.id} steps[${i}] 缺 label`);
    }
  }
});

test('冒烟场景在最小假 view 上全绿；引擎不在运行态时失败点指得准', async () => {
  const mk = () => createDriver({
    view: {
      dispatchInput() {}, dispatchVoiceWakeup() {},
      dispatchHostCapabilityEvent() {}, requestRender() {},
    },
    sleep: async () => {},
    screenshot: (name) => ({ name, dataUrl: 'data:image/png;base64,AA==' }),
  });
  const smoke = SCENARIOS.find((s) => s.id === 'smoke');

  const okDriver = mk();
  const okView = { isRunning: () => true };
  const okReport = await okDriver.runScenario(smoke.build({ view: okView }));
  assert.equal(okReport.ok, true, okReport.summary);
  assert.equal(okReport.shots.length, 1);

  const badDriver = mk();
  const badView = { isRunning: () => false };
  const badReport = await badDriver.runScenario(smoke.build({ view: badView }));
  assert.equal(badReport.ok, false);
  assert.match(badReport.failure.reason, /运行态/);
});
