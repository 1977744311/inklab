// 热重载的接线：fs.watch → 攒批 → /api/watch 的 SSE。
// 攒批算法本身（去抖、maxWait）与忽略表在 inklab-host.test.mjs 用假钟、纯函数钉住；
// 这里钉住接线：hello 与 change 事件的形状、忽略表真的接进了 watcher、「保存即推送」回调、断线与关服务的收尾。
//
// fs 事件的条数与批次由操作系统决定（一次写盘可能是一批也可能是两批），所以断言只认「某个文件出现了 /
// 某个文件没出现」，不数批次。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { appendFile, copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createServeSandbox } from './support/serve-sandbox.mjs';

const FIXTURE_AIX = new URL('../fixtures/minimal.aix', import.meta.url).pathname;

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

test('关服务：已连上的页面被收尾', async () => {
  const lab = await sandbox.serve.createInkLabServer({ input: sandbox.appDir, port: 0, env: {}, log: () => {} });
  const stream = openEvents(lab);
  await stream.hello();
  await lab.close();
  await until(() => stream.ended, 'SSE 连接随服务关闭');
});
