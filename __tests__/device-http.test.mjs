import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceHandler } from '../lib/node/device-http.mjs';
import { FOREIGN_HOSTS, LOOPBACK_HOSTS } from './support/loopback-hosts.mjs';

const TOKEN = 'session-token';

/** 记录每次调用的假真机服务：返回值是 { via: 方法名 }，需要时按入参抛错。 */
function fakeService() {
  const calls = [];
  const method = (name) => (...args) => {
    calls.push([name, ...args]);
    const first = args[0];
    if (first?.value === 'conflict') throw Object.assign(new Error('真机正在执行另一个操作'), { statusCode: 409 });
    if (first?.value === 'boom') throw new Error('boom');
    return { via: name };
  };
  const stream = (name) => (...args) => {
    calls.push([name, ...args.filter((a) => typeof a === 'string')]);
    args.at(-1).end(`stream:${name}`);
  };
  const service = {
    token: TOKEN,
    artifacts: new Map(),
    status: method('status'), scenarios: method('scenarios'), agents: method('agents'), run: method('run'),
    enable: method('enable'), select: method('select'), acquire: method('acquire'), release: method('release'),
    manual: method('manual'), push: method('push'), open: method('open'), exit: method('exit'),
    setAutoPush: method('setAutoPush'), screenshot: method('screenshot'), startRun: method('startRun'), cancel: method('cancel'),
    saveRecording: method('saveRecording'),
    logs: { subscribe: stream('logs.subscribe') },
    imu: {
      status: method('imu.status'), setMode: method('imu.setMode'), listen: method('imu.listen'), save: method('imu.save'),
      mark: method('imu.mark'), clear: method('imu.clear'), live: method('imu.live'),
    },
    mirror: {
      snapshot: method('mirror.snapshot'), subscribe: stream('mirror.subscribe'), start: method('mirror.start'), stop: method('mirror.stop'),
    },
  };
  return { service, calls };
}

async function withHandler(t, { service = fakeService().service, options } = {}) {
  const handler = createDeviceHandler(service, options);
  const server = createServer(async (req, res) => {
    if (!await handler(req, res, new URL(req.url, 'http://localhost'))) { res.writeHead(404); res.end('outside'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

function call(base, { method = 'GET', path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null;
        try { json = JSON.parse(text); } catch { /* 不是 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const auth = { 'x-inklab-device-token': TOKEN };
const post = (base, route, body, headers = {}) => call(base, { method: 'POST', path: `/api/device/${route}`,
  headers: { 'content-type': 'application/json', ...auth, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

test('不是 /api/device/ 的请求不归它管', async (t) => {
  const base = await withHandler(t);
  const response = await call(base, { path: '/api/other' });
  assert.equal(response.text, 'outside');
});

test('入口校验：非本机 Host、跨源 Origin、cross-site 都在碰服务之前被挡', async (t) => {
  const { service, calls } = fakeService();
  const base = await withHandler(t, { service });
  for (const headers of [{ Host: 'rebound.invalid:8790' }, { Origin: 'https://elsewhere.invalid' }, { 'sec-fetch-site': 'cross-site' }]) {
    const response = await call(base, { path: '/api/device/status', headers });
    assert.equal(response.status, 403);
    assert.match(response.json.error, /只允许本机同源/);
  }
  // 哪些 Host 算本机，与服务的其余路由是同一个答案（loopback.mjs），不在这里另有一套
  for (const host of FOREIGN_HOSTS) {
    assert.equal((await call(base, { path: '/api/device/status', headers: { Host: host } })).status, 403, host);
  }
  assert.deepEqual(calls, []);
  for (const host of LOOPBACK_HOSTS) {
    assert.equal((await call(base, { path: '/api/device/status', headers: { Host: host } })).status, 200, host);
  }
  assert.equal((await call(base, { path: '/api/device/status', headers: { Host: 'localhost:8790', Origin: 'http://localhost:8790' } })).status, 200);
  const same = await call(base, { path: '/api/device/status' });
  assert.equal(same.status, 200);
  assert.equal(same.headers['cache-control'], 'no-store');
  assert.match(same.headers['content-type'], /^application\/json/);
});

test('令牌：status、artifact、mirror 事件流不要；其余读写都要；日志事件流认路径里的令牌', async (t) => {
  const { service, calls } = fakeService();
  const base = await withHandler(t, { service });
  assert.equal((await call(base, { path: '/api/device/status' })).status, 200);
  for (const path of ['scenarios', 'mirror/status', 'agents', 'imu', 'run/r1']) {
    const denied = await call(base, { path: `/api/device/${path}` });
    assert.equal(denied.status, 403, path);
    assert.match(denied.json.error, /token 无效/);
    assert.equal((await call(base, { path: `/api/device/${path}`, headers: { 'x-inklab-device-token': 'stale' } })).status, 403, path);
  }
  assert.deepEqual(calls.map((c) => c[0]), ['status'], '令牌不对时一个方法也没调');
  assert.equal((await call(base, { method: 'POST', path: '/api/device/enable', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await call(base, { path: '/api/device/artifact/nope' })).status, 404, 'artifact 不要令牌（同源即可）');
  assert.equal((await call(base, { path: '/api/device/logs/events/stale' })).status, 403);
  const logs = await call(base, { path: `/api/device/logs/events/${TOKEN}` });
  assert.equal(logs.text, 'stream:logs.subscribe');
  const events = await call(base, { path: '/api/device/mirror/events/m1' });
  assert.equal(events.text, 'stream:mirror.subscribe');
  assert.deepEqual(calls.slice(1), [['logs.subscribe'], ['mirror.subscribe', 'm1']]);
});

test('GET 路由：每条转给对应的方法，run/<id> 带上 id', async (t) => {
  const { service, calls } = fakeService();
  const base = await withHandler(t, { service });
  const expected = [['scenarios', 'scenarios'], ['mirror/status', 'mirror.snapshot'], ['agents', 'agents'], ['imu', 'imu.status'], ['run/r1', 'run']];
  for (const [path, via] of expected) {
    const response = await call(base, { path: `/api/device/${path}`, headers: auth });
    assert.equal(response.status, 200, path);
    assert.deepEqual(response.json, { via }, path);
  }
  assert.deepEqual(calls, [['scenarios'], ['mirror.snapshot'], ['agents'], ['imu.status'], ['run', 'r1']]);
});

test('artifact：登记过的素材按类型原样回，nosniff、不缓存；文件名只在登记了时才带', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'inklab-http-artifact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { service } = fakeService();
  await writeFile(join(dir, 'a.bin'), Buffer.from([0, 255, 1]));
  service.artifacts.set('plain', { path: join(dir, 'a.bin'), type: 'application/octet-stream' });
  service.artifacts.set('named', { path: join(dir, 'a.bin'), type: 'video/mp4', filename: 'movie.mp4' });
  const base = await withHandler(t, { service });
  const plain = await call(base, { path: '/api/device/artifact/plain' });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['content-type'], 'application/octet-stream');
  assert.equal(plain.headers['x-content-type-options'], 'nosniff');
  assert.equal(plain.headers['cache-control'], 'no-store');
  assert.equal(plain.headers['content-disposition'], undefined);
  const named = await call(base, { path: '/api/device/artifact/named' });
  assert.equal(named.headers['content-disposition'], 'inline; filename="movie.mp4"');
  const missing = await call(base, { path: '/api/device/artifact/other' });
  assert.deepEqual([missing.status, missing.json], [404, { error: '没有这份素材' }]);
});

test('POST 路由表：每条转给对应的方法，只转它认的字段', async (t) => {
  const { service, calls } = fakeService();
  const base = await withHandler(t, { service });
  const table = [
    ['enable', {}, [['enable']]],
    ['select', { serial: 'A', extra: 1 }, [['select', 'A']]],
    ['acquire', {}, [['acquire']]],
    ['release', {}, [['release']]],
    ['command', { command: 'key', value: 'right', waitMs: 5, holdMs: 7, capturePath: '/etc/passwd' },
      [['manual', { command: 'key', value: 'right', waitMs: 5, holdMs: 7 }]]],
    ['push', { page: 'pages/a/index', extra: 1 }, [['push', { page: 'pages/a/index' }]]],
    ['open', { page: 'pages/b/index', agentId: 'agent-1', extra: 1 }, [['open', { page: 'pages/b/index', agentId: 'agent-1' }]]],
    ['exit', {}, [['exit']]],
    ['auto-push', { enabled: true }, [['setAutoPush', true]]],
    ['imu/mode', { mode: 'replay', trace: 't' }, [['imu.setMode', { mode: 'replay', trace: 't' }]]],
    ['imu/listen', {}, [['imu.listen']]],
    ['imu/save', { name: 'n' }, [['imu.save', { name: 'n' }]]],
    ['imu/mark', { label: 'L' }, [['imu.mark', 'L']]],
    ['imu/clear', {}, [['imu.clear']]],
    ['imu/live', { type: 'pose' }, [['imu.live', { type: 'pose' }]]],
    ['capture', { name: 'shot', ocr: true }, [['screenshot', 'shot', { ocr: true }]]],
    ['capture', { name: 'shot', ocr: 'yes' }, [['screenshot', 'shot', { ocr: false }]]],
    ['run', { id: 'scene' }, [['startRun', 'scene']]],
    ['stop', {}, [['cancel']]],
    ['mirror/start', {}, [['mirror.start', { keepAwake: true }]]],
    ['mirror/start', { keepAwake: false }, [['mirror.start', { keepAwake: false }]]],
    ['mirror/stop', {}, [['mirror.stop']]],
  ];
  for (const [route, body, expectedCalls] of table) {
    calls.length = 0;
    const response = await post(base, route, body);
    assert.equal(response.status, 200, route);
    assert.equal(typeof response.json.via, 'string', route);
    assert.deepEqual(calls, expectedCalls, route);
  }
});

test('请求体：要 application/json、不超过 256 KiB、空体当 {}、坏 JSON 报 400', async (t) => {
  const { service, calls } = fakeService();
  const base = await withHandler(t, { service });
  const plain = await call(base, { method: 'POST', path: '/api/device/enable', headers: { 'content-type': 'text/plain', ...auth }, body: '{}' });
  assert.deepEqual([plain.status, plain.json.error], [400, '需要 application/json']);
  const none = await call(base, { method: 'POST', path: '/api/device/enable', headers: auth });
  assert.deepEqual([none.status, none.json.error], [400, '需要 application/json']);
  const empty = await call(base, { method: 'POST', path: '/api/device/select', headers: { 'content-type': 'application/json', ...auth } });
  assert.equal(empty.status, 200, '没有请求体也行');
  const huge = await call(base, { method: 'POST', path: '/api/device/select', headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify({ serial: 'x'.repeat(256 * 1024) }) });
  assert.deepEqual([huge.status, huge.json.error], [400, '请求过大']);
  const broken = await call(base, { method: 'POST', path: '/api/device/select', headers: { 'content-type': 'application/json', ...auth }, body: '{' });
  assert.equal(broken.status, 400);
  assert.equal(typeof broken.json.error, 'string');
  assert.deepEqual(calls, [['select', undefined]], '只有「空体」那一次进到了 select');
});

test('错误映射：服务抛的 statusCode 原样回，没有就是 400；不认识的路由 404；非 GET/POST 405', async (t) => {
  const base = await withHandler(t);
  const conflict = await post(base, 'command', { command: 'key', value: 'conflict' });
  assert.deepEqual([conflict.status, conflict.json], [409, { error: '真机正在执行另一个操作' }]);
  const boom = await post(base, 'command', { command: 'key', value: 'boom' });
  assert.deepEqual([boom.status, boom.json], [400, { error: 'boom' }]);
  const unknown = await post(base, 'nope', {});
  assert.deepEqual([unknown.status, unknown.json], [404, { error: 'unknown route' }]);
  for (const method of ['PUT', 'DELETE']) {
    const response = await call(base, { method, path: '/api/device/enable', headers: auth });
    assert.deepEqual([response.status, response.json], [405, { error: 'method not allowed' }], method);
  }
  assert.equal((await call(base, { method: 'PUT', path: '/api/device/enable' })).status, 403, '没令牌先 403，不泄露路由');
});

test('JSON 回复：成功与各类错误都是 application/json 且不缓存', async (t) => {
  const base = await withHandler(t);
  const replies = [
    ['成功', 200, await call(base, { path: '/api/device/status' })],
    ['非本机 Host', 403, await call(base, { path: '/api/device/status', headers: { Host: 'rebound.invalid:8790' } })],
    ['令牌无效', 403, await call(base, { path: '/api/device/agents' })],
    ['素材不存在', 404, await call(base, { path: '/api/device/artifact/nope' })],
    ['不认识的路由', 404, await post(base, 'nope', {})],
    ['方法不允许', 405, await call(base, { method: 'PUT', path: '/api/device/enable', headers: auth })],
    ['请求体不合法', 400, await call(base, { method: 'POST', path: '/api/device/enable', headers: { 'content-type': 'text/plain', ...auth }, body: '{}' })],
    ['服务抛的状态码', 409, await post(base, 'command', { command: 'key', value: 'conflict' })],
    ['录像上传', 201, await call(base, { method: 'POST', path: '/api/device/recording', headers: { 'content-type': 'video/mp4', ...auth }, body: Buffer.from('mp4') })],
  ];
  for (const [label, status, response] of replies) {
    assert.equal(response.status, status, label);
    assert.deepEqual([response.headers['content-type'], response.headers['cache-control']], ['application/json; charset=utf-8', 'no-store'], label);
    assert.notEqual(response.json, null, label);
  }
});

test('出错时连接已经断了：不再往里写', async () => {
  const { service } = fakeService();
  service.status = () => { throw new Error('boom'); };
  const writes = [];
  const res = { destroyed: true, setHeader() {}, writeHead: (...args) => writes.push(args), end: (...args) => writes.push(args) };
  const req = { method: 'GET', headers: { host: '127.0.0.1:8790' } };
  assert.equal(await createDeviceHandler(service)(req, res, new URL('http://127.0.0.1:8790/api/device/status')), true);
  assert.deepEqual(writes, []);
});
