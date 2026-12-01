// e2e-evidence.test.mjs — e2e 收尾取证这一段：CDP 连接断开不能变成「页面执行超时」的假象，
// 大块数据（截图 dataUrl）按片取，单张取图失败不拖垮整份报告。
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
import { judgeScenario, saveShots } from '../lib/node/e2e.mjs';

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

test('runner 取截图报告时不让页面把 dataUrl 塞进同一条响应', async () => {
  const src = await readFile(new URL('../lib/node/e2e.mjs', import.meta.url), 'utf8');
  const calls = src.match(/__inklab\.e2eShotReport\([^`]*`/g) || [];
  assert.ok(calls.length >= 1);
  for (const c of calls) assert.match(c, /includeDataUrls: false/);
  assert.match(src, /__inklab\.e2eShotSlice\(/);
});
