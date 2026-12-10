// e2e.test.mjs — e2e runner 的纯逻辑：参数解析、DevTools 地址提取、页面 URL 拼装、
// --runtime 的通道名解析。Chrome/CDP/服务那部分只能真跑验证（npm run e2e）。
// 场景级 LLM 声明与录像带在 e2e-llm.test.mjs，场景结论与网络账面在 e2e-evidence.test.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseE2eArgs, buildPageUrl, resolveRequestedRuntimes } from '../lib/node/e2e.mjs';
import { extractDevtoolsWsUrl } from '../lib/node/e2e-browser.mjs';
import { LLM_MODES } from '../lib/caps/llm.mjs';
import { LIGHTING_PROFILES, PREVIEW_MODES } from '../lib/lighting.mjs';

test('Widget entry survives CLI parsing and construction of the scenario URL', () => {
  const widget = 'widgets/rank/index';
  const options = parseE2eArgs(['fixtures/demo', '--widget', widget]);
  assert.equal(options.widget, widget);
  assert.equal(new URL(buildPageUrl('http://localhost/', options)).searchParams.get('widget'), widget);
  assert.throws(() => parseE2eArgs(['fixtures/demo', '--widget']), /--widget/);
});

test('参数解析：场景可多次给也可逗号分隔，未知参数与坏 llm 模式当场抛', () => {
  const opts = parseE2eArgs([
    'apps/x', '--scenario', 'a,b', '--scenario', 'c',
    '--llm', 'replay', '--cassette', 'e2e/cassettes/x.json', '--accept', '--headed',
    '--runtime', 'studio-canary', '--preview', 'optical', '--lighting', 'indoor-bright',
    '--report-dir', 'artifacts/run',
  ]);
  assert.equal(opts.appDir, 'apps/x');
  assert.deepEqual(opts.scenarios, ['a', 'b', 'c']);
  assert.equal(opts.llm, 'replay');
  assert.equal(opts.cassette, 'e2e/cassettes/x.json');
  assert.equal(opts.accept, true);
  assert.equal(opts.headed, true);
  assert.equal(opts.runtime, 'studio-canary');
  assert.equal(opts.preview, 'optical');
  assert.equal(opts.lighting, 'indoor-bright');
  assert.equal(opts.reportDir, 'artifacts/run');
  assert.equal(opts.netGuard, true, '外域出网默认挡下：不给开关就是挡');
  assert.equal(parseE2eArgs(['apps/x', '--no-netguard']).netGuard, false);
  assert.equal(opts.video, true, '舞台录屏默认开：成片进 e2e/report/，随报告可再生');
  assert.equal(parseE2eArgs(['apps/x', '--no-video']).video, false);
  assert.equal(parseE2eArgs(['apps/x']).preview, 'studio', '默认回归证据必须对齐 Studio 黑底');

  assert.throws(() => parseE2eArgs(['--什么鬼']), /不认识的参数/);
  assert.throws(() => parseE2eArgs(['apps/x', '--llm', 'maybe']), /off\/live\/record\/replay/);
  assert.throws(() => parseE2eArgs(['apps/x', '--preview', 'fake']), /studio\/optical/);
});

test('参数解析：--llm / --preview / --lighting 认的取值就是各自权威列表里的，越界的报出全部合法值', () => {
  for (const mode of LLM_MODES) assert.equal(parseE2eArgs(['apps/x', '--llm', mode]).llm, mode);
  for (const { id } of PREVIEW_MODES) assert.equal(parseE2eArgs(['apps/x', '--preview', id]).preview, id);
  for (const { id } of LIGHTING_PROFILES) assert.equal(parseE2eArgs(['apps/x', '--lighting', id]).lighting, id);
  assert.throws(() => parseE2eArgs(['apps/x', '--llm', 'maybe']), /--llm 只能是 off\/live\/record\/replay，收到 maybe/);
  assert.throws(() => parseE2eArgs(['apps/x', '--preview', 'fake']), /--preview 只能是 studio\/optical，收到 fake/);
  assert.throws(() => parseE2eArgs(['apps/x', '--lighting', 'dusk']),
    /--lighting 只能是 absolute-dark\/indoor-bright\/night-low-light，收到 dusk/);
});

test('DevTools 地址：从 Chrome stderr 里抠 ws url，抠不到返回 null', () => {
  const noise = 'Fontconfig warning\nDevTools listening on ws://127.0.0.1:9222/devtools/browser/abc-def\nother';
  assert.equal(extractDevtoolsWsUrl(noise), 'ws://127.0.0.1:9222/devtools/browser/abc-def');
  assert.equal(extractDevtoolsWsUrl('nothing here'), null);
});

test('页面 URL：E2E 永远钉死 mock 相机与蓝牙，llm 模式与录像走查询参数', () => {
  assert.equal(buildPageUrl('http://127.0.0.1:8788/'), 'http://127.0.0.1:8788/?camera=mock&bluetooth=mock');
  assert.equal(new URL(buildPageUrl('http://127.0.0.1:8788/?camera=computer')).searchParams.get('camera'), 'mock');
  assert.equal(new URL(buildPageUrl('http://127.0.0.1:8788/?bluetooth=computer')).searchParams.get('bluetooth'), 'mock');
  const u = new URL(buildPageUrl('http://127.0.0.1:8788/', {
    llmMode: 'replay', cassette: 'e2e/cassettes/a.json', model: 'inklab-cassette', documentToken: '2-x',
    runtime: 'studio-stable,studio-canary', preview: 'studio', lighting: 'absolute-dark',
  }));
  assert.equal(u.searchParams.get('llm'), 'replay');
  assert.equal(u.searchParams.get('cassette'), 'e2e/cassettes/a.json');
  assert.equal(u.searchParams.get('llm-model'), 'inklab-cassette');
  assert.equal(u.searchParams.get('e2e-doc'), '2-x');
  assert.equal(u.searchParams.get('runtimes'), 'studio-stable,studio-canary');
  assert.equal(u.searchParams.get('preview'), 'studio');
  assert.equal(u.searchParams.get('lighting'), 'absolute-dark');
  // 外域闸只在显式关掉时才写进 URL——默认值不该在地址栏里留噪声。
  assert.equal(new URL(buildPageUrl('http://127.0.0.1:8788/')).searchParams.get('netguard'), null);
  assert.equal(new URL(buildPageUrl('http://127.0.0.1:8788/', { netGuard: true })).searchParams.get('netguard'), null);
  assert.equal(new URL(buildPageUrl('http://127.0.0.1:8788/', { netGuard: false })).searchParams.get('netguard'), '0');
});

test('--runtime 可写通道名：换成本机可用的 lane；不认识的列出可用项；没写时记下默认 lane', () => {
  const manifest = {
    runtimeDefault: 'npm-ink-0.20.0',
    runtimeAliases: { latest: 'npm-ink-0.20.0', daily: 'npm-ink-0.21.0-daily.9', studio: null },
    runtimes: [
      { id: 'npm-ink-0.20.0', available: true },
      { id: 'npm-ink-0.21.0-daily.9', available: true },
      { id: 'craft-0.18.0', available: false },
    ],
  };
  assert.deepEqual(resolveRequestedRuntimes('latest,daily,latest', manifest).ids, ['npm-ink-0.20.0', 'npm-ink-0.21.0-daily.9']);
  assert.deepEqual(resolveRequestedRuntimes('npm-ink-0.20.0', manifest).ids, ['npm-ink-0.20.0']);
  const bad = resolveRequestedRuntimes('studio,craft-0.18.0,craft-stable', manifest);
  assert.deepEqual(bad.missing, ['studio', 'craft-0.18.0', 'craft-stable']);
  assert.deepEqual(bad.available, ['npm-ink-0.20.0', 'npm-ink-0.21.0-daily.9']);
  assert.deepEqual(resolveRequestedRuntimes(null, manifest).ids, ['npm-ink-0.20.0']);
});
