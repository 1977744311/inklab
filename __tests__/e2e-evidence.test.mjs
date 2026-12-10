// e2e-evidence.test.mjs — e2e 收尾取证这一段：CDP 连接断开不能变成「页面执行超时」的假象，
// 大块数据（截图 dataUrl）按片取，单张取图失败不拖垮整份报告。
// 同文件也钉场景结论（judgeScenario）与网络账面（summarizeNetLog）的口径。
//
// 背景：Chrome DevTools 协商 permessage-deflate，Node 自带 WebSocket（undici ≥7.x）对解压后
// 单条消息写死 4MiB 上限，超了直接 close 1006。旧 runner 把一整场 ~20 张 DPR2 截图的 dataUrl
// 塞进一条 Runtime.evaluate 响应，连接被掐断后所有在途请求干等到 60s 超时，整份报告丢失。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CDP_CHUNK_CHARS, createCdp, readChunkedString } from '../lib/node/e2e-browser.mjs';
import { judgeScenario, saveShots, summarizeNetLog } from '../lib/node/e2e-evidence.mjs';

/** 够 createCdp 用的假 WebSocket：记下发出的帧，测试手动触发 open / message / close。 */
class FakeWebSocket {
  static last = null;
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.listeners = new Map();
    FakeWebSocket.last = this;
  }
  addEventListener(type, fn, opts = {}) {
    const list = this.listeners.get(type) || [];
    list.push({ fn, once: Boolean(opts.once) });
    this.listeners.set(type, list);
  }
  emit(type, ev = {}) {
    const list = this.listeners.get(type) || [];
    this.listeners.set(type, list.filter((l) => !l.once));
    for (const l of list) l.fn(ev);
  }
  send(text) { this.sent.push(JSON.parse(text)); }
  close() { this.emit('close', { code: 1000, reason: '' }); }
}

test('CDP 连接断开：在途请求当场失败（不再干等超时），之后的 send 也立即失败', async () => {
  const cdp = createCdp('ws://devtools', { WebSocketImpl: FakeWebSocket });
  const ws = FakeWebSocket.last;
  ws.emit('open');
  await cdp.ready();

  const ok = cdp.send('Runtime.evaluate', { expression: '1' }, 'S');
  ws.emit('message', { data: JSON.stringify({ id: ws.sent[0].id, result: { result: { value: 1 } } }) });
  assert.deepEqual(await ok, { result: { value: 1 } });
  assert.equal(ws.sent[0].sessionId, 'S');
  assert.equal(cdp.closed, false);

  const inflight = cdp.send('Runtime.evaluate', { expression: 'bigReport()' }, 'S');
  // undici 解压超 4MiB 时的实际表现：error 事件 + close 1006，没有任何 CDP 错误响应。
  ws.emit('error');
  ws.emit('close', { code: 1006, reason: '' });
  await assert.rejects(inflight, /DevTools 连接已断开（WebSocket error|DevTools 连接已断开（close 1006/);
  assert.equal(cdp.closed, true);
  await assert.rejects(cdp.send('Runtime.evaluate', { expression: '2' }), /DevTools 连接已断开/);
  assert.equal(ws.sent.length, 2, '断开后不该再往死连接上写');
});

test('CDP 握手失败：ready() 拒绝，不误报成「连接已断开」之外的悬挂', async () => {
  const cdp = createCdp('ws://nowhere', { WebSocketImpl: FakeWebSocket });
  FakeWebSocket.last.emit('error');
  await assert.rejects(cdp.ready(), /连不上 DevTools/);
});

test('分片读大字符串：每片不超过上限，拼回原文；总长漂移、空片都当场抛', async () => {
  const text = 'data:image/png;base64,' + 'A'.repeat(2_500_003);
  const reads = [];
  const out = await readChunkedString(async (start, end) => {
    reads.push(end - start);
    return { total: text.length, text: text.slice(start, end) };
  });
  assert.equal(out, text);
  assert.ok(reads.every((n) => n <= CDP_CHUNK_CHARS));
  assert.equal(reads.length, Math.ceil(text.length / CDP_CHUNK_CHARS));
  assert.ok(CDP_CHUNK_CHARS * 2 < 4 * 1024 * 1024, '单片（JSON 包一层后）必须远离 4MiB 上限');

  assert.equal(await readChunkedString(async () => ({ total: 0, text: '' })), '');
  let calls = 0;
  await assert.rejects(readChunkedString(async (s, e) => {
    calls += 1;
    return { total: calls === 1 ? 10 : 11, text: 'x'.repeat(Math.min(e, 10) - s) };
  }, { chunkChars: 4 }), /总长变了/);
  await assert.rejects(readChunkedString(async () => ({ total: 5, text: '' })), /空片/);
  await assert.rejects(readChunkedString(async () => null), /坏形状/);
});

test('截图落盘：逐张取图，单张失败只记问题，其余照写；--accept 无 stamp 不收编基线', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inklab-shots-'));
  try {
    const reportDir = join(root, 'report');
    const appDir = join(root, 'app');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const urls = { a: `data:image/png;base64,${png.toString('base64')}`, c: `data:image/png;base64,${png.toString('base64')}` };
    const fetchDataUrl = async (name) => {
      if (name === 'b') throw new Error('页面执行超时');
      return urls[name];
    };
    const shots = ['a', 'b', 'c'].map((name) => ({ name, width: 2, height: 2 }));
    const saved = await saveShots({
      shots, stamp: 'S1', fetchDataUrl, id: 'flow', reportDir, reportRel: 'e2e/report', appDir, accept: true,
    });
    assert.deepEqual(saved.files, ['e2e/report/flow/a.png', 'e2e/report/flow/c.png']);
    assert.equal(saved.problems.length, 1);
    assert.match(saved.problems[0], /「b」没取回来：页面执行超时/);
    assert.deepEqual(await readFile(join(reportDir, 'flow', 'a.png')), png);
    assert.deepEqual((await readdir(join(appDir, 'e2e', 'baselines', 'flow'))).sort(), ['a.json', 'a.png', 'c.json', 'c.png']);
    assert.equal(JSON.parse(await readFile(join(appDir, 'e2e', 'baselines', 'flow', 'a.json'), 'utf8')).sourceStamp, 'S1');

    // 截图报告没做成（拿不到 stamp）：报告目录照写，但不能写出没有源码指纹的基线。
    const noStamp = await saveShots({
      shots: [{ name: 'd', width: null, height: null }], stamp: null,
      fetchDataUrl: async () => urls.a, id: 'other', reportDir, reportRel: '.', appDir, accept: true,
    });
    assert.deepEqual(noStamp.files, ['other/d.png']);
    await assert.rejects(readdir(join(appDir, 'e2e', 'baselines', 'other')), /ENOENT/);

    const bad = await saveShots({
      shots: [{ name: 'e' }], fetchDataUrl: async () => 'data:text/plain,hi', id: 'x', reportDir, reportRel: '.', appDir,
    });
    assert.deepEqual(bad.files, []);
    assert.match(bad.problems[0], /不是 PNG dataUrl/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('场景结论：取证出岔子（截图报告失败 / 截图没取回）时步骤全绿也判不过', () => {
  const report = { ok: true, summary: '全部通过' };
  assert.equal(judgeScenario({ report, shotReport: null, accepted: false }).ok, true);
  const v = judgeScenario({
    report, shotReport: null, accepted: false,
    evidenceProblems: ['截图报告失败：页面执行超时（60000ms）', '', null],
  });
  assert.equal(v.ok, false);
  assert.deepEqual(v.problems, ['截图报告失败：页面执行超时（60000ms）']);
});

test('场景结论里的基线问题逐项说清：变了/新增/未采/陈旧只列不为 0 的，新增后带处理办法', () => {
  const shot = (name, status, stale = false) => ({ name, status, stale });
  const judge = (baseline) => judgeScenario({
    report: { ok: true, summary: '3 步全部通过' },
    shotReport: { hasBaselines: true, baseline },
    accepted: false,
  }).problems;
  assert.deepEqual(
    judge([shot('a', 'changed'), shot('b', 'new'), shot('c', 'missing'), shot('d', 'match', true), shot('e', 'match')]),
    ['截图基线不通过：变了 1 · 新增 1（有基线的工程冒出没基线的屏，先 --accept 收编） · 未采 1 · 陈旧 1'],
  );
  assert.deepEqual(
    judge([shot('a', 'match'), shot('b', 'new'), shot('c', 'new')]),
    ['截图基线不通过：新增 2（有基线的工程冒出没基线的屏，先 --accept 收编）'],
  );
  assert.deepEqual(judge([shot('a', 'match', true)]), ['截图基线不通过：陈旧 1']);
});

test('runner 取截图报告时不让页面把 dataUrl 塞进同一条响应', async () => {
  const runner = await readFile(new URL('../lib/node/e2e.mjs', import.meta.url), 'utf8');
  const evidence = await readFile(new URL('../lib/node/e2e-evidence.mjs', import.meta.url), 'utf8');
  const calls = runner.match(/__inklab\.e2eShotReport\([^`]*`/g) || [];
  assert.ok(calls.length >= 1);
  for (const c of calls) assert.match(c, /includeDataUrls: false/);
  assert.match(evidence, /__inklab\.e2eShotSlice\(/);
});

test('场景结论：步骤失败恒 fail；基线只在工程已有基线时强制；--accept 本轮只收不判', () => {
  const passSteps = { ok: true, summary: '3 步全部通过' };
  const failSteps = { ok: false, summary: '第 2/3 步失败：…' };
  const cleanShots = { hasBaselines: true, baseline: [{ name: 'a', status: 'match', stale: false }] };
  const changedShots = { hasBaselines: true, baseline: [{ name: 'a', status: 'changed', stale: false }] };
  const noBaselines = { hasBaselines: false, baseline: [{ name: 'a', status: 'new', stale: false }] };

  assert.equal(judgeScenario({ report: passSteps, shotReport: cleanShots, accepted: false }).ok, true);
  assert.equal(judgeScenario({ report: failSteps, shotReport: cleanShots, accepted: false }).ok, false);

  const changed = judgeScenario({ report: passSteps, shotReport: changedShots, accepted: false });
  assert.equal(changed.ok, false);
  assert.match(changed.problems.join('\n'), /基线/);

  // 工程还没建过基线：不逼着 fail，提示走 --accept（在 runner 输出里）
  assert.equal(judgeScenario({ report: passSteps, shotReport: noBaselines, accepted: false }).ok, true);
  // --accept 本轮收编，不拿旧基线判
  assert.equal(judgeScenario({ report: passSteps, shotReport: changedShots, accepted: true }).ok, true);

  const replayMiss = judgeScenario({
    report: passSteps,
    shotReport: cleanShots,
    accepted: false,
    llmMode: 'replay',
    llmExchanges: [{ outcome: 'replay-miss' }],
  });
  assert.equal(replayMiss.ok, false, 'replay 未命中不能被应用兜底掩盖');
  assert.match(replayMiss.problems.join('\n'), /LLM 回放未命中 1 次/);
  assert.equal(judgeScenario({
    report: passSteps,
    shotReport: cleanShots,
    accepted: false,
    llmMode: 'replay',
    llmExchanges: [{ outcome: 'replay-hit' }],
  }).ok, true);

  // 设计内非命中：场景声明 expectOutcomes 后按精确多重集对账
  const base = { report: passSteps, shotReport: cleanShots, accepted: false, llmMode: 'replay' };
  // ① 声明与实际吻合（顺序无关）→ 通过
  assert.equal(judgeScenario({
    ...base,
    llmExchanges: [{ outcome: 'fault:http' }, { outcome: 'replay-miss' }, { outcome: 'replay-hit' }],
    llmExpect: ['replay-miss', 'fault:http'],
  }).ok, true, '声明内的失灵演练不该红');
  // ② 预期的 fault 没发生 → 红（比旧闸更严的方向）
  const missingFault = judgeScenario({
    ...base,
    llmExchanges: [{ outcome: 'replay-hit' }],
    llmExpect: ['fault:http'],
  });
  assert.equal(missingFault.ok, false, '声明了的失灵没演出来同样是回归');
  assert.match(missingFault.problems.join('\n'), /与场景声明不符/);
  // ③ 冒出声明外的 miss → 红
  assert.equal(judgeScenario({
    ...base,
    llmExchanges: [{ outcome: 'replay-miss' }, { outcome: 'replay-miss' }],
    llmExpect: ['replay-miss'],
  }).ok, false, '声明外的额外 miss 照样红');
  // ④ 未声明时维持旧契约：任何 miss 即红（上面 replayMiss 用例已钉）
});

// ── 本轮的网络账面要留进 last-run.json ───────────────────────
//
// 「全程零真实外呼」此前只活在场景内的一条断言里：跑完就没了，事后翻报告看不出这一轮到底
// 有没有东西打出去、被挡下的是谁。runReport 里存两张按域名收敛的名单之后，这个结论才有留痕。

test('网络账面：按域名分成「被闸挡下」与「真放行」两张名单，只看 fetch 层', () => {
  const rows = [
    // 拦截器层记的是「引擎想发什么」，与「实际出去了什么」不是一回事——账只认 fetch 层。
    { layer: 'interceptor', url: 'https://trips.example/api/weather', method: 'GET', decision: 'continue' },
    { layer: 'fetch', url: 'https://trips.example/api/weather', method: 'GET', decision: 'external-stub' },
    { layer: 'fetch', url: 'https://trips.example/api/spots', method: 'GET', decision: 'external-stub' },
    { layer: 'fetch', url: 'http://127.0.0.1:5173/app/lib/x.js', method: 'GET', decision: 'pass' },
    { layer: 'fetch', url: 'http://127.0.0.1:5173/api/manifest', method: 'GET', decision: 'pass' },
    { layer: 'fetch', url: 'https://trips.example/api/trips', method: 'POST', decision: 'status' },
    { layer: 'fetch', url: 'https://other.example/x', method: 'GET', decision: 'block' },
  ];
  const net = summarizeNetLog(rows, { truncatedLog: false });

  assert.equal(net.fetchCalls, 6, '只数 fetch 层');
  assert.deepEqual(net.externalStubs, [{ origin: 'https://trips.example', count: 2 }],
    '被外域闸挡下的按域名收敛（挡的是谁得看得见，不能只说「挡了」）');
  assert.deepEqual(net.passed, [{ origin: 'http://127.0.0.1:5173', count: 2 }],
    '真放行的只有宿主自己 = 本轮零真实外呼');
  assert.equal(net.stubbed, 1, '场景显式桩掉的单独记，不与外域闸混为一谈');
  assert.equal(net.blocked, 1);
  assert.equal(net.truncatedLog, false);
});

test('网络账面：真打到外网的域名必须出现在 passed 里（这条就是要查的事）', () => {
  const net = summarizeNetLog([
    { layer: 'fetch', url: 'https://trips.example.com/api/weather', method: 'GET', decision: 'pass' },
    { layer: 'fetch', url: 'http://127.0.0.1:5173/api/manifest', method: 'GET', decision: 'pass' },
  ]);
  assert.deepEqual(net.passed.map((p) => p.origin).sort(),
    ['http://127.0.0.1:5173', 'https://trips.example.com'],
    '闸被关掉/绕开时，账面上必须能一眼看出是哪个线上域名真出去了');
});

test('网络账面：日志被闸丢过就把 truncatedLog 带进报告（账不完整不许装作完整）', () => {
  const net = summarizeNetLog([], { truncatedLog: true });
  assert.equal(net.truncatedLog, true, 'passed 是空的可能只是因为记录被丢了——这个区别必须留在报告里');
  assert.deepEqual(net.passed, []);
});

test('网络账面：坏输入不炸（拿不到 caps.net 时报告照样写得出来）', () => {
  assert.deepEqual(summarizeNetLog(null).passed, []);
  assert.deepEqual(summarizeNetLog(undefined).externalStubs, []);
  assert.equal(summarizeNetLog([{ layer: 'fetch', url: '', decision: 'pass' }]).passed[0].origin, '(空)');
  assert.equal(summarizeNetLog([{ layer: 'fetch', url: 'not a url', decision: 'pass' }]).passed[0].origin, 'not a url');
});
