// 热重载：攒批算法（去抖、maxWait）与忽略表用假钟、纯函数钉住；
// 接线（fs.watch → 攒批 → /api/watch 的 SSE）起真服务钉住：hello 与 change 事件的形状、
// 忽略表真的接进了 watcher、「保存即推送」回调、断线与关服务的收尾。
//
// fs 事件的条数与批次由操作系统决定（一次写盘可能是一批也可能是两批），所以接线部分的断言只认
// 「某个文件出现了 / 某个文件没出现」，不数批次。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { appendFile, copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createChangeBatcher, WATCH_DEBOUNCE_MS, shouldIgnoreWatchPath } from '../lib/node/serve-watch.mjs';
import { createServeSandbox } from './support/serve-sandbox.mjs';

const FIXTURE_AIX = new URL('../fixtures/minimal.aix', import.meta.url).pathname;

// ── 假钟：把 setTimeout 变成「手动拨表」 ────────────────────────────────

function fakeClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { seq += 1; timers.set(seq, { at: now + Number(ms || 0), fn }); return seq; },
    clearTimeout: (h) => { timers.delete(h); },
    /** 拨表 ms 毫秒，按到点顺序触发。 */
    tick(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [handle, timer] = due;
        timers.delete(handle);
        now = timer.at;
        timer.fn();
      }
      now = target;
    },
    pending: () => timers.size,
  };
}

// ── 热重载：变化攒批 ────────────────────────────────────────────────────

test('一次保存的一串 fs 事件只推一次重载', () => {
  const clock = fakeClock();
  const flushes = [];
  const batcher = createChangeBatcher({
    onFlush: (paths) => flushes.push(paths),
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now,
  });

  // 编辑器一次保存常发好几条（rename + change，原子替换更多）
  batcher.push('app.wxss');
  clock.tick(20);
  batcher.push('app.wxss');
  clock.tick(20);
  batcher.push('pages/home/index.ink');
  assert.equal(flushes.length, 0, '安静期没过完不该推');

  clock.tick(WATCH_DEBOUNCE_MS);
  assert.equal(flushes.length, 1, '一串事件只推一批');
  assert.deepEqual(flushes[0].sort(), ['app.wxss', 'pages/home/index.ink'], '同一文件去重，不同文件都带上');
});

test('持续写盘不会把 flush 无限期顶掉（maxWait 兜底）', () => {
  const clock = fakeClock();
  const flushes = [];
  const batcher = createChangeBatcher({
    onFlush: (paths) => flushes.push(paths),
    delayMs: 200, maxWaitMs: 500,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now,
  });

  // 每 100ms 来一条：trailing 去抖单独用会永远等不到安静期
  for (let i = 0; i < 10; i += 1) { batcher.push(`f${i}.js`); clock.tick(100); }
  assert.ok(flushes.length >= 1, '到了 maxWait 必须推一次，不能一直攒着');
  assert.ok(flushes[0].length >= 4, `第一批应当把攒下的都带上，实际 ${flushes[0].length} 个`);
});

test('攒批期间没有事件就不推，stop 之后也不会再推', () => {
  const clock = fakeClock();
  const flushes = [];
  const batcher = createChangeBatcher({
    onFlush: (paths) => flushes.push(paths),
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now,
  });
  clock.tick(5000);
  assert.equal(flushes.length, 0);

  batcher.push('a.js');
  batcher.stop();
  clock.tick(5000);
  assert.equal(flushes.length, 0, 'stop 之后那批就该丢掉（关服务时不该再回调）');
  assert.equal(clock.pending(), 0, '定时器要清干净，别留野表');
});

test('watch 忽略：编辑器临时文件与 e2e 产物不触发重载，e2e/scenarios 例外', () => {
  // 编辑器临时物
  assert.equal(shouldIgnoreWatchPath('.git/index'), true);
  assert.equal(shouldIgnoreWatchPath('pages/home/index.ink.swp'), true);
  assert.equal(shouldIgnoreWatchPath('app.js~'), true);
  // 正常源码要触发
  assert.equal(shouldIgnoreWatchPath('pages/home/index.ink'), false);
  assert.equal(shouldIgnoreWatchPath('app.js'), false);
  // e2e 的读写物不触发：跑测写报告/基线若触发整包重载，等于自己打断自己
  assert.equal(shouldIgnoreWatchPath('e2e/baselines/onboarding-goal/x.png'), true);
  assert.equal(shouldIgnoreWatchPath('e2e/report/last-run.json'), true);
  assert.equal(shouldIgnoreWatchPath('e2e/cassettes/default.json'), true);
  // 但改场景脚本要触发（宿主重载时会重新 import 场景清单）
  assert.equal(shouldIgnoreWatchPath('e2e/scenarios/onboarding-goal.mjs'), false);
});

// ── 接线：起真服务 ────────────────────────────────────────────────────────

let sandbox;

before(async () => {
  sandbox = await createServeSandbox({ copy: ['lib'], cached: ['stub'] });
});

after(async () => {
  await sandbox.cleanup();
});

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** 反复调 fn 直到它返回真值；超时就把说明摆出来。 */
async function until(fn, what, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`等不到：${what}`);
    await sleep(20);
  }
}

/** promise 在 ms 内没落定就失败——比整个测试挂到超时好定位。 */
function within(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`超时：${what}`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 连上 /api/watch，把收到的 SSE 事件攒进 events。心跳等注释行不算事件。 */
function openEvents(lab) {
  const events = [];
  let buffer = '';
  let ended = false;
  let response = null;
  const req = http.get(new URL('/api/watch', lab.url), { agent: false }, (res) => {
    response = res;
    res.setEncoding('utf8');
    res.on('data', (text) => {
      buffer += text;
      for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const event = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.+)$/m.exec(block)?.[1];
        if (event) events.push({ event, data: JSON.parse(data) });
      }
    });
    res.on('close', () => { ended = true; });
  });
  req.on('error', () => { ended = true; });
  const changed = () => events.filter((e) => e.event === 'change');
  return {
    events,
    changed,
    /** 已推送过的所有文件。 */
    pushed: () => new Set(changed().flatMap((e) => e.data.files)),
    get ended() { return ended; },
    get response() { return response; },
    close: () => req.destroy(),
    hello: () => until(() => events.find((e) => e.event === 'hello'), 'hello 事件'),
  };
}

async function touch(path, content = String(Math.random())) {
  await mkdir(dirname(join(sandbox.appDir, path)), { recursive: true });
  await writeFile(join(sandbox.appDir, path), content);
}

async function withLab(opts, fn) {
  const lines = [];
  const lab = await sandbox.serve.createInkLabServer({
    input: sandbox.appDir, port: 0, env: {}, log: (l) => lines.push(l), ...opts,
  });
  try { return await fn(lab, lines); } finally { await lab.close(); }
}

test('hello 事件说明工程与热重载是否可用；改源码推一条 change，seq 递增', async () => {
  await withLab({}, async (lab) => {
    assert.equal(lab.watching, true);
    const stream = openEvents(lab);
    const hello = await stream.hello();
    assert.equal(stream.response.headers['content-type'], 'text/event-stream; charset=utf-8');
    assert.equal(stream.response.headers['cache-control'], 'no-store');
    assert.deepEqual(hello.data, { input: lab.input, sourceType: 'directory', watching: true });

    await touch('pages/home/index.ink');
    const first = await until(() => stream.changed().find((e) => e.data.files.includes('pages/home/index.ink')), '第一次 change');
    assert.equal(typeof first.data.at, 'number');
    assert.equal(first.data.count, first.data.files.length);
    assert.ok(first.data.seq >= 1);

    await touch('pages/home/second.ink');
    const second = await until(() => stream.changed().find((e) => e.data.files.includes('pages/home/second.ink')), '第二次 change');
    assert.ok(second.data.seq > first.data.seq, 'seq 随每次推送递增');
    stream.close();
  });
});

test('编辑器临时文件与 e2e 产物不触发推送；e2e/scenarios 例外', async () => {
  await withLab({}, async (lab) => {
    const stream = openEvents(lab);
    await stream.hello();
    const ignored = ['.hidden', 'pages/home/draft.ink.swp', 'notes.tmp', 'e2e/report/out.json', 'e2e/baselines/x.png'];
    for (const path of ignored) await touch(path);
    await touch('e2e/scenarios/flow.mjs');
    await touch('marker.js'); // 最后写：它出现时，前面的事件都已经被处理过了
    await until(() => stream.pushed().has('marker.js') && stream.pushed().has('e2e/scenarios/flow.mjs'), 'marker.js 与场景脚本的 change');
    for (const path of ignored) assert.equal(stream.pushed().has(path), false, `${path} 不该被推送`);
    stream.close();
  });
});

test('源码目录保存时通知设备服务（保存即推送）；断线的页面不再被推', async () => {
  let saved = 0;
  const deviceService = { sourceChanged: () => { saved += 1; return true; }, close: async () => {} };
  await withLab({ deviceService }, async (lab, lines) => {
    const stream = openEvents(lab);
    await stream.hello();
    await touch('a.js');
    await until(() => stream.pushed().has('a.js'), 'a.js 的 change');
    assert.ok(saved >= 1);
    assert.ok(lines.some((l) => /源码变化 \d+ 个文件 → 推给 1 个宿主页面/.test(l)), lines.join('\n'));
    assert.ok(lines.includes('[inklab] 保存即推送：排队推到真机'), lines.join('\n'));

    stream.close();
    await sleep(100); // 等服务端看到连接断开
    await touch('b.js');
    await until(() => lines.some((l) => /源码变化 \d+ 个文件 → 推给 0 个宿主页面/.test(l)), '断线后的推送日志（0 个页面）');
  });
});

test('.aix 发布包变了：推的是包名，也不通知设备服务', async () => {
  const aix = join(sandbox.scratch, 'pkg.aix');
  await copyFile(FIXTURE_AIX, aix);
  let saved = 0;
  const deviceService = { sourceChanged: () => { saved += 1; return true; }, close: async () => {} };
  await withLab({ input: aix, deviceService }, async (lab) => {
    const stream = openEvents(lab);
    const hello = await stream.hello();
    assert.equal(hello.data.sourceType, 'aix');
    await appendFile(aix, '\n');
    const change = await until(() => stream.changed()[0], 'change');
    assert.deepEqual(change.data.files, ['pkg.aix']);
    assert.equal(saved, 0);
    stream.close();
  });
});

test('关服务：已连上的页面被收尾，监听也停了', async () => {
  const lines = [];
  const lab = await sandbox.serve.createInkLabServer({ input: sandbox.appDir, port: 0, env: {}, log: (l) => lines.push(l) });
  const stream = openEvents(lab);
  try {
    await stream.hello();
    await within(lab.close(), 3000, '关服务（SSE 连接没被收尾就会一直等）');
    await until(() => stream.ended, 'SSE 连接随服务关闭');

    // 关了之后再改文件：watcher 与攒批定时器都该停了，不会再有热重载的动静。
    const quiet = lines.length;
    await touch('after-close.js');
    await sleep(WATCH_DEBOUNCE_MS + 300);
    assert.deepEqual(lines.slice(quiet), []);
  } finally {
    stream.close();
  }
});
