import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { adbBinary } from '../lib/node/adb.mjs';
import { createDeviceHandler } from '../lib/node/device-http.mjs';
import { loadDeviceScenarios } from '../lib/node/device-scenarios.mjs';
import { createDeviceService, readDeviceConfig, pngMetadata, MAX_DEVICE_RECORDING_BYTES } from '../lib/node/device-service.mjs';
import { parseDeviceArgs } from '../lib/node/device-e2e.mjs';
import { nullDeviceLogs } from './support/device-logs.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=', 'base64');
const vision = { status: async () => ({ available: true }), read: async () => ({ status: 'available', text: '完成3组' }) };
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)]);
async function fixture(t, { asrText = true, sleepFn, disconnectGraceMs } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'inklab-device-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appDir = join(root, 'app');
  await mkdir(join(appDir, 'e2e/device-scenarios'), { recursive: true });
  const calls = [];
  const execute = async (file, args) => {
    calls.push({ file, args });
    if (args[0] === 'devices') return { stdout: 'List of devices attached\nA device model:RG_glasses\nB unauthorized\n' };
    if (args[2] === 'exec-out') return { stdout: png };
    const pathIndex = args.indexOf('--capture');
    if (pathIndex !== -1) await writeFile(args[pathIndex + 1], png);
    return { stdout: JSON.stringify({ dispatched: true, resultVerified: false }) };
  };
  const service = createDeviceService({ appDir, enabled: true, profile: 'test-adapter', asrText,
    outputDir: join(root, 'output'), execute, vision, sleepFn, logStream: nullDeviceLogs(), lockDir: join(root, 'locks'), disconnectGraceMs });
  t.after(() => service.close());
  await service.status();
  return { root, appDir, calls, service, execute };
}

async function httpFixture(t, options) {
  const data = await fixture(t);
  const handler = createDeviceHandler(data.service, options);
  const server = createServer(async (req, res) => {
    if (!await handler(req, res, new URL(req.url, 'http://localhost'))) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  return { ...data, server, url: `http://127.0.0.1:${server.address().port}` };
}

function rawUpload(url, headers, chunks = [], end = true) {
  return new Promise((resolve, reject) => {
    const req = request(`${url}/api/device/recording`, { method: 'POST', headers }, (res) => {
      const data = [];
      res.on('data', (chunk) => data.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(data).toString()) }));
    });
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    if (end) req.end(); else req.flushHeaders();
  });
}

test('设备序列号的文法：select 只认字母、数字与 . _ : -，1–128 个字符', async (t) => {
  const { service } = await fixture(t);
  for (const value of ['', 'a'.repeat(129), 'A B', 'A;reboot', 'A$(id)', 'A/B', 'A%1', '设备', 'A\n', 22, null, undefined, {}]) {
    await assert.rejects(service.select(value), /无效设备序列号/, JSON.stringify(value) ?? 'undefined');
  }
  for (const value of ['Z', 'a.b_c:d-e', '192.168.1.5:5555', 'emulator-5554', 'a'.repeat(128)]) {
    await assert.rejects(service.select(value), /设备未连接或尚未授权/, `${value}：文法合法，只是设备清单里没有`);
  }
});

test('explicit selected device, fixed argv, and unmodified raw PNG evidence', async (t) => {
  const { service, calls } = await fixture(t);
  await assert.rejects(service.select('B'), /未连接|尚未授权/);
  await assert.rejects(service.manual({ command: 'key', value: 'right' }), /请选择/);
  await service.select('A');
  await service.manual({ command: 'say', value: '今天练了几组了', waitMs: 0 });
  assert.ok(calls.some((c) => c.args.includes('今天练了几组了') && c.args.includes('A')));
  const shot = await service.screenshot('proof', { ocr: true });
  assert.deepEqual(await readFile(shot.file), png);
  assert.equal(shot.modified, false);
  assert.equal(shot.source, 'adb-raw-png');
  assert.deepEqual({ width: shot.width, height: shot.height }, { width: 1, height: 1 });
  assert.equal(shot.ocr.text, '完成3组');
  assert.equal(shot.sha256, createHash('sha256').update(png).digest('hex'));
  assert.equal(pngMetadata(png).sha256, shot.sha256);
  await assert.rejects(service.manual({ command: 'shell', value: 'reboot' }), /不支持/);
  await assert.rejects(service.manual({ command: 'key', value: 'right; reboot' }), /不支持/);
});

test('without an adapter, basic keys and PNG capture use ADB', async (t) => {
  const waits = [];
  const adb = adbBinary();
  const { service, calls } = await fixture(t, { asrText: false, sleepFn: async (ms) => { waits.push(ms); } });
  assert.equal((await service.status()).capabilities.wakeAssistant, false);
  await service.select('A');
  const receipt = await service.manual({ command: 'key', value: 'right', waitMs: 0 });
  assert.equal(receipt.dispatched, true);
  assert.equal(receipt.resultVerified, false);
  assert.deepEqual(calls.at(-1), { file: adb, args: ['-s', 'A', 'shell', 'input', 'keyevent', '22'] });
  for (const [name, code] of [['left', '21'], ['right', '22'], ['up', '19'], ['down', '20'], ['enter', '66'], ['back', '4'], ['wake', '224']]) {
    await service.manual({ command: 'key', value: name, waitMs: 0 });
    assert.deepEqual(calls.at(-1), { file: adb, args: ['-s', 'A', 'shell', 'input', 'keyevent', code] }, name);
  }
  for (const value of ['toString', '__proto__', 'power', 'long-press', '', 22, null, undefined]) {
    await assert.rejects(service.manual({ command: 'key', value, waitMs: 0 }), /不支持的按键/, String(value));
  }
  await service.manual({ command: 'key', value: 'back', waitMs: 900 });
  assert.deepEqual(waits, [900]);
  const shot = await service.screenshot('adb-raw');
  assert.deepEqual(calls.at(-1), { file: adb, args: ['-s', 'A', 'exec-out', 'screencap', '-p'] });
  assert.deepEqual(await readFile(shot.file), png);
  await assert.rejects(service.manual({ command: 'wake-assistant' }), /长按唤醒适配器/);
  await assert.rejects(service.manual({ command: 'capture' }), /截图接口/);
});

test('scene evidence is saved to local run.json and no package identity is fabricated', async (t) => {
  const { service, appDir } = await fixture(t);
  await service.select('A');
  await writeFile(join(appDir, 'e2e/device-scenarios/query.json'), JSON.stringify({ id: 'query',
    device: { steps: [{ say: '今天练了几组了', waitMs: 0 }, { expectText: '完成3组' }] } }));
  const started = await service.startRun('query');
  while (service.run(started.id).status === 'running') await new Promise((r) => setTimeout(r, 1));
  const result = service.run(started.id);
  assert.equal(result.status, 'passed');
  const report = JSON.parse(await readFile(result.reportFile));
  assert.equal(report.businessVerified, true);
  assert.equal(report.package.verification, 'not-observed-by-inklab');
  assert.equal(report.serial, 'A');
});

test('释放真机会等在途设备操作收尾，并丢弃它后面排队的保存', async (t) => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { service } = await fixture(t, { asrText: false, sleepFn: () => { entered.resolve(); return finish.promise; } });
  await service.select('A');
  const running = service.manual({ command: 'key', value: 'right', waitMs: 10 });
  await entered.promise;
  try {
    assert.equal(service.sourceChanged(), true);
    const ending = service.release();
    assert.ok((await service.status()).lock.owned);
    assert.equal(service.sourceChanged(), false);
    await assert.rejects(service.push(), { statusCode: 409 });
    finish.resolve();
    await running;
    assert.deepEqual(await ending, { released: true });
  } finally { finish.resolve(); }
  const { lock, push } = await service.status();
  assert.equal(lock.owner, null);
  assert.equal(push.status, 'idle');
  assert.equal(push.pending, false);
});

test('刷新和多个真机标签页共用占用，只有最后一页断开才自动释放', async (t) => {
  const { service } = await fixture(t, { disconnectGraceMs: 20 });
  await service.select('A');
  function tab() {
    const res = Object.assign(new EventEmitter(), { writeHead() {}, end() {} });
    service.logs.subscribe(res);
    return () => res.emit('close');
  }
  const first = tab();
  const second = tab();
  await service.acquire();
  first();
  await delay(40);
  assert.ok((await service.status()).lock.owned);
  second();
  const refreshed = tab();
  await delay(40);
  assert.ok((await service.status()).lock.owned);
  refreshed();
  assert.equal(service.sourceChanged(), true, '重连窗口内的保存先挂起');
  await delay(40);
  const { lock, push } = await service.status();
  assert.equal(lock.owner, null);
  assert.equal(push.pending, false);
  assert.equal(push.status, 'idle', '最后一页确实关闭，挂起的保存不能再推');
});

test('cross-origin and missing-token writes cannot reach ADB', async (t) => {
  const { service, calls } = await fixture(t);
  const handler = createDeviceHandler(service);
  const server = createServer(async (req, res) => {
    if (!await handler(req, res, new URL(req.url, 'http://localhost'))) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const before = calls.length;
  let response = await fetch(`${url}/api/device/select`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"serial":"A"}' });
  assert.equal(response.status, 403);
  response = await fetch(`${url}/api/device/status`, { headers: { Origin: 'https://example.org' } });
  assert.equal(response.status, 403);
  response = await fetch(`${url}/api/device/select`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-inklab-device-token': service.token, Origin: url }, body: '{"serial":"A"}' });
  assert.equal(response.status, 200);
  assert.equal(calls.length, before + 1, 'only same-origin token-authenticated selection enumerates ADB');
});

test('disabled real-device service never probes ADB', async () => {
  const service = createDeviceService({ appDir: '/tmp/no-app', execute() { throw new Error('must not execute'); } });
  assert.equal((await service.status()).enabled, false);
  await assert.rejects(service.manual({ command: 'key', value: 'right' }), /还没启用/);
  await assert.rejects(service.saveRecording(mp4, 'video/mp4'), /还没启用/);
});

test('binary recordings persist privately under generated names and registered artifacts preserve exact bytes', async (t) => {
  const { service, root, url, calls } = await httpFixture(t);
  const before = calls.length;
  const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80]);
  const ids = new Set();
  for (const [mimeType, body] of [['video/mp4;codecs=avc1.42E01E', mp4], ['video/webm', webm], ['video/mp4', mp4]]) {
    const response = await fetch(`${url}/api/device/recording?filename=../../outside.html`, {
      method: 'POST', headers: { 'content-type': mimeType, 'x-inklab-device-token': service.token,
        'content-disposition': 'attachment; filename="../../outside.html"' }, body,
    });
    assert.equal(response.status, 201);
    const saved = await response.json();
    ids.add(saved.id);
    assert.match(saved.filename, /^inklab-real-glasses-[a-f0-9-]{36}\.(mp4|webm)$/);
    assert.equal(saved.path, join(root, 'output/recordings', saved.filename));
    assert.equal(saved.bytes, body.length);
    assert.equal(saved.sha256, createHash('sha256').update(body).digest('hex'));
    assert.equal((await stat(saved.path)).mode & 0o777, 0o600);
    assert.equal((await stat(join(root, 'output/recordings'))).mode & 0o777, 0o700);
    assert.deepEqual(await readFile(saved.path), body);
    const artifact = await fetch(`${url}${saved.url}`);
    assert.equal(artifact.status, 200);
    assert.equal(artifact.headers.get('content-type'), mimeType.split(';')[0]);
    assert.equal(artifact.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await artifact.arrayBuffer()), body);
    assert.equal((await fetch(`${url}${saved.url}`, { headers: { Origin: 'https://elsewhere.invalid' } })).status, 403);
  }
  assert.equal(ids.size, 3, 'repeated saves cannot overwrite a previous recording');
  assert.equal(calls.length, before, 'saving/reading finished video never touches ADB or the device lock');
  assert.equal((await fetch(`${url}/api/device/artifact/unregistered-id`)).status, 404);
  assert.equal((await fetch(`${url}/api/device/artifact/%2e%2e%2foutside.html`)).status, 404);
});

test('recording upload rejects cross-origin, DNS-rebound and unauthenticated writes before saving', async (t) => {
  const { service, url, root } = await httpFixture(t);
  for (const headers of [
    {}, { 'x-inklab-device-token': 'old-session-token' },
    { 'x-inklab-device-token': service.token, Origin: 'https://elsewhere.invalid' },
    { 'x-inklab-device-token': service.token, 'sec-fetch-site': 'cross-site' },
    { 'x-inklab-device-token': service.token, Host: 'rebound.invalid:8790' },
  ]) {
    const response = await rawUpload(url, { 'content-type': 'video/mp4', ...headers }, [mp4]);
    assert.equal(response.status, 403);
  }
  await assert.rejects(readdir(join(root, 'output/recordings')), { code: 'ENOENT' });
});

test('recording upload bounds declared and chunked bodies and stops stalled uploads', { timeout: 5000 }, async (t) => {
  const { service, url, root } = await httpFixture(t, { recordingMaxBytes: 32, recordingTimeoutMs: 40 });
  const headers = { 'content-type': 'video/mp4', 'x-inklab-device-token': service.token };
  const declared = await rawUpload(url, { ...headers, 'content-length': String(MAX_DEVICE_RECORDING_BYTES + 1) });
  assert.equal(declared.status, 413);
  const chunked = await rawUpload(url, headers, [mp4, mp4]);
  assert.equal(chunked.status, 413);
  const stalled = await rawUpload(url, headers, [mp4], false);
  assert.equal(stalled.status, 408);
  assert.match(stalled.body.error, /超时/);
  await assert.rejects(readdir(join(root, 'output/recordings')), { code: 'ENOENT' });
});

test('recording upload rejects empty or mismatched containers without creating an artifact', async (t) => {
  const { service, url, root } = await httpFixture(t);
  for (const [type, body, status] of [['application/json', mp4, 415], ['video/mp4', Buffer.alloc(0), 400],
    ['video/webm', mp4, 400], ['video/mp4', Buffer.from('<html>not a movie</html>'), 400]]) {
    const response = await rawUpload(url, { 'content-type': type, 'x-inklab-device-token': service.token }, [body]);
    assert.equal(response.status, status);
  }
  assert.equal(service.artifacts.size, 0);
  await assert.rejects(readdir(join(root, 'output/recordings')), { code: 'ENOENT' });
});

test('aborted recording upload leaves no partial movie or registered artifact', async (t) => {
  const { service, url, root } = await httpFixture(t);
  await new Promise((resolve) => {
    const req = request(`${url}/api/device/recording`, { method: 'POST', headers: {
      'content-type': 'video/mp4', 'x-inklab-device-token': service.token,
    } });
    req.on('error', () => {});
    req.write(mp4);
    setTimeout(() => { req.destroy(); resolve(); }, 10);
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(service.artifacts.size, 0);
  await assert.rejects(readdir(join(root, 'output/recordings')), { code: 'ENOENT' });
});

test('device CLI requires explicit scenario and serial', () => {
  assert.throws(() => parseDeviceArgs(['apps/a']), /用法/);
  assert.deepEqual(parseDeviceArgs(['apps/a', '--serial', 'A', '--scenario', 'one', '--scenario', 'two', '--out', '/tmp/report']),
    { input: 'apps/a', serial: 'A', scenarios: ['one', 'two'], output: '/tmp/report', list: false });
});

// The standalone host discovers capability declarations at the selected app, not a sibling repository.
test('project device config supplies ASR capability and a relocatable control script', async (t) => {
  const { root, appDir, calls, service: unused, execute } = await fixture(t);
  t.after(() => unused.close());
  assert.deepEqual(readDeviceConfig(appDir), {});
  await writeFile(join(appDir, 'inklab.device.json'), JSON.stringify({ profile: 'custom', asrText: true, controlScript: 'adapters/control.mjs' }));
  assert.equal(readDeviceConfig(appDir).asrText, true);
  const service = createDeviceService({ appDir, enabled: true, execute, vision, outputDir: join(root, 'configured-output'), logStream: nullDeviceLogs(), lockDir: join(root, 'locks') });
  t.after(() => service.close());
  const status = await service.status();
  assert.equal(status.profile, 'custom');
  assert.equal(status.capabilities.asrText, true);
  await service.select('A');
  await service.manual({ command: 'say', value: '测试', waitMs: 0 });
  assert.ok(calls.some(call => call.file === process.execPath && call.args[0] === join(appDir, 'adapters/control.mjs')));
});

// Packaged inputs are files; optional source-project sidecars must not block loading them.
test('an AIX input has no source project device config or scenarios', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'inklab-package-input-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'app.aix');
  await writeFile(input, Buffer.from('package'));
  assert.deepEqual(readDeviceConfig(input), {});
  assert.deepEqual(await loadDeviceScenarios(input), []);
  const service = createDeviceService({ appDir: input, enabled: false });
  assert.equal((await service.status()).enabled, false);
});
