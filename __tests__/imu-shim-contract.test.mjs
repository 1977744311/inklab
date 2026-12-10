// 设备端 IMU 替身（lib/device-imu/shim.js）与服务端之间的协议契约：
//   打包（imu-build.mjs）写配置、烘轨迹 → 替身读；替身写录制行 → 日志解析（device-logs.mjs）、解码与收集（imu-trace.mjs）、
//   device-imu.mjs 收；device-imu.mjs 的 sendLive 下发 ↔ 替身的 handleLive 接；替身回的 hello / state / session / ended / error / exit ↔ attachLive 收。
// 替身是推进眼镜里跑的脚本，别的测试都不加载它；两头各写一遍的前缀、字段名、消息类型、轨迹行格式，改了一边另一边不跟，
// 只会在真机上表现为「录不到数据」「下发没反应」。这里用真的打包函数暂存一份调试包，把里面的替身装进本进程
// （引擎自带的传感器类、WebSocket、wx 换成假的，其余全是真的），让它和真的服务端模块在进程内对话。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createImuControl } from '../lib/node/device-imu.mjs';
import { parseLogLine } from '../lib/node/device-logs.mjs';
import { bakeTraces, stageImuBuild } from '../lib/node/imu-build.mjs';
import { encodeTrace, normalizeTrace } from '../lib/imu-trace.mjs';

const CLASS_NAMES = { absoluteOrientation: 'AbsoluteOrientationSensor', accelerometer: 'Accelerometer', gyroscope: 'Gyroscope', magnetometer: 'Magnetometer' };

const TRACE = normalizeTrace({
  name: 'guided', device: { model: 'RG_glasses', source: 'guided' },
  sensors: { absoluteOrientation: { frequency: 60, rows: [[0, 0, 0, 0, 1], [16, 0.1, 0, 0, 0.995], [32, 0, 0, 0, 1]] } },
  segments: [{ id: 'nod', label: '点头', from: 0, to: 32, expect: { nod: 1 } }],
});

/** 带一条轨迹的工程目录：打包函数要一个能复制的目录，实时下发要从 e2e/traces 里读轨迹。 */
async function makeApp(t) {
  const root = await mkdtemp(join(tmpdir(), 'inklab-imu-shim-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appDir = join(root, 'app');
  await mkdir(join(appDir, 'e2e', 'traces'), { recursive: true });
  await writeFile(join(appDir, 'app.json'), JSON.stringify({ pages: [], permissions: [] }));
  await writeFile(join(appDir, 'e2e', 'traces', 'guided.json'), JSON.stringify(encodeTrace(TRACE)));
  return appDir;
}

/** 假日志流：设备的一行走真的行解析，只有认成录制行的才交给订阅者（和 device-logs 的真路径一致）。 */
function fakeLogs() {
  const listeners = new Set();
  return {
    onImu(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    feed(text) {
      const entry = parseLogLine(`  1794927391.297  2009  9153 I Ink     : ink_script::console: ${text}`);
      if (entry?.source === 'imu') for (const fn of listeners) fn(entry);
    },
  };
}

/** 引擎自带的传感器类的替身：测试用 reading() 递一条读数。 */
function fakeNativeClass(kind, instances) {
  return class FakeNative {
    constructor(options) { this.options = options; this.listeners = {}; this.started = false; instances.push(this); }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    start() { this.started = true; }
    stop() { this.started = false; }
    reading(values, timestamp) {
      this.timestamp = timestamp;
      if (kind === 'absoluteOrientation') this.quaternion = values; else [this.x, this.y, this.z] = values;
      for (const fn of this.listeners.reading || []) fn({ type: 'reading' });
    }
    fail(name, message) { for (const fn of this.listeners.error || []) fn({ type: 'error', error: { name, message } }); }
  };
}

/** 假 WebSocket：替身 new 出来的实例记在 sockets 里，由测试接线、手动 onopen。 */
function fakeWebSocketClass(sockets) {
  return class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 0; sockets.push(this); }
    send() { throw new Error('测试还没接线'); }
    close() {}
  };
}

/**
 * 用真的打包函数暂存一份调试包，把里面的 __inklab__/imu.js（替身）装进本进程。
 * natives：要给替身准备「引擎原生类」的传感器名；返回 { natives: { 名: [实例…] }, sockets, lines（console.log 的每一行）, errors（console.error 的每次调用） }。
 */
async function installShim(t, appDir, stageOptions, { natives = [], websocket = false } = {}) {
  const lines = [];
  const errors = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.map(String).join(' ')); });
  t.mock.method(console, 'error', (...args) => { errors.push(args); });
  const instances = Object.fromEntries(natives.map((kind) => [kind, []]));
  for (const kind of natives) globalThis[CLASS_NAMES[kind]] = fakeNativeClass(kind, instances[kind]);
  const sockets = [];
  const originalWebSocket = globalThis.WebSocket;
  if (websocket) globalThis.WebSocket = fakeWebSocketClass(sockets);
  t.after(() => {
    for (const name of Object.values(CLASS_NAMES)) delete globalThis[name];
    globalThis.WebSocket = originalWebSocket;
  });

  const staged = await stageImuBuild(appDir, stageOptions);
  t.after(() => staged.cleanup());
  // 真机上 `wx` 是 Ink 运行时自带的模块；暂存目录里没有，放一个只会「退出成功」的假的。
  const modules = join(dirname(staged.dir), 'node_modules', 'wx');
  await mkdir(modules, { recursive: true });
  await writeFile(join(modules, 'package.json'), JSON.stringify({ name: 'wx', type: 'module', exports: './index.js' }));
  await writeFile(join(modules, 'index.js'), 'export default { exitMiniProgram({ success }) { success(); } };\n');
  await import(pathToFileURL(join(staged.dir, '__inklab__', 'imu.js')).href);
  return { natives: instances, sockets, lines, errors };
}

/** 让已经排上的「网络」投递跑完。 */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 把设备上的替身（它 new 出来的假 WebSocket）和服务端的 attachLive 接起来：设备发出的每条消息记一份再交给服务端，
 * 服务端下发的隔一拍再交给设备（真的网络不是同步的）。返回设备发出的消息列表。
 */
function wire(ws, imu) {
  const fromDevice = [];
  const server = { send: (text) => setImmediate(() => ws.onmessage({ data: text })), close() {} };
  ws.send = (text) => { fromDevice.push(JSON.parse(text)); server.onMessage(text); };
  imu.attachLive(server);
  ws.readyState = 1;
  ws.onopen();
  return fromDevice;
}

async function until(predicate, what) {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`等不到：${what}`);
}

/** 实时模式的整套接线：暂存实时调试包、装进替身、把替身的假 WebSocket 接到真的 attachLive 上；command 下发一条命令并等它送达。 */
async function startLive(t) {
  const appDir = await makeApp(t);
  const imu = createImuControl({ appDir, logs: fakeLogs() });
  await imu.setMode({ mode: 'live' });
  const plan = await imu.buildPlan({ liveUrl: 'ws://127.0.0.1:1/api/device/imu/live/test' });
  imu.installedAs('live');
  const shim = await installShim(t, appDir, { mode: plan.mode, label: plan.label, build: plan.build, liveUrl: plan.liveUrl },
    { natives: ['absoluteOrientation'], websocket: true });
  const [ws] = shim.sockets;
  assert.equal(ws.url, plan.liveUrl);
  const fromDevice = wire(ws, imu);
  const command = async (message) => { const result = await imu.sendLive(message); await settle(); return result; };
  return { imu, plan, shim, fromDevice, command };
}

test('录制：替身写的日志行，经真的行解析进真的收集器，读数一个不差；故障也报得上来', async (t) => {
  const appDir = await makeApp(t);
  const logs = fakeLogs();
  const imu = createImuControl({ appDir, logs });
  await imu.setMode({ mode: 'record' });
  const plan = await imu.buildPlan();
  imu.installedAs('record');
  const shim = await installShim(t, appDir, { mode: plan.mode, label: plan.label, build: plan.build }, { natives: ['accelerometer'] });

  const sensor = new globalThis.Accelerometer({ frequency: 50 });
  sensor.start();
  const [native] = shim.natives.accelerometer;
  native.reading([0.1, 0.2, 9.8], 1000);
  native.reading([0.2, 0.3, 9.7], 1020);
  native.fail('NotReadableError', 'boom');
  sensor.stop();
  for (const line of shim.lines) logs.feed(line);

  const stats = imu.recorder.stats();
  assert.deepEqual(
    { samples: stats.sensors.accelerometer.samples, broken: stats.broken, errors: stats.errors },
    { samples: 2, broken: 0, errors: [{ sensor: 'accelerometer', error: 'NotReadableError', message: 'boom' }] },
  );
  const trace = imu.recorder.toTrace({ name: 'roundtrip' });
  assert.deepEqual(trace.sensors.accelerometer.samples.map(({ t: at, x, y, z }) => [at, x, y, z]), [[0, 0.1, 0.2, 9.8], [20, 0.2, 0.3, 9.7]]);
  assert.equal(trace.sensors.accelerometer.frequency, 50);
  assert.deepEqual(shim.errors, []);
});

test('回放：打包烘进配置的轨迹，替身按轨迹的行放出来', async (t) => {
  const appDir = await makeApp(t);
  const shim = await installShim(t, appDir, { mode: 'replay', label: '回放', build: 'b1', traces: bakeTraces(TRACE) });

  const sensor = new globalThis.AbsoluteOrientationSensor({ frequency: 60 });
  const got = [];
  sensor.addEventListener('reading', () => got.push([...sensor.quaternion]));
  t.after(() => sensor.stop());
  sensor.start();
  await until(() => got.length >= 3, '回放的三条读数');
  sensor.stop();
  assert.deepEqual(got, [[0, 0, 0, 1], [0.1, 0, 0, 0.995], [0, 0, 0, 1]]);
  assert.deepEqual(shim.errors, []);
});

test('实时：替身与真的 attachLive / sendLive 对话——报版本、下发姿态、清除、轨迹、注入故障，状态与事件都回得来', async (t) => {
  const { imu, plan, shim, fromDevice, command } = await startLive(t);
  assert.deepEqual(fromDevice, [{ type: 'hello', build: plan.build, label: plan.label, sessions: [] }]);
  assert.equal((await imu.status()).live.connected, true);

  const sensor = new globalThis.AbsoluteOrientationSensor({ frequency: 60 });
  const readings = [];
  const failures = [];
  sensor.addEventListener('reading', () => readings.push([...sensor.quaternion]));
  sensor.addEventListener('error', (event) => failures.push(event.error.name));
  t.after(() => sensor.stop()); // 姿态按频率一直发，断言失败时也要停下来，不然进程退不出去
  sensor.start();
  assert.deepEqual(fromDevice.at(-1), { type: 'session', sensor: 'absoluteOrientation', state: 'start', frequency: 60 });
  const sourceOf = async () => (await imu.status()).live.state.sessions[0].source;

  const natives = shim.natives.absoluteOrientation;
  // 引擎原生传感器现在是不是在出读数：最近一个还开着的原生实例递一条，看应用拿到的是不是它。
  const running = () => natives.findLast((native) => native.started);
  const NATIVE_READING = [0.5, 0.5, 0.5, 0.5];
  const nativeFlows = () => { running().reading(NATIVE_READING, 1); assert.deepEqual(readings.at(-1), NATIVE_READING); };

  // 开始时没有轨迹也没有姿态：读数来自引擎的原生传感器。
  nativeFlows();

  // 姿态：服务端下发此刻的读数，设备按它发读数（原生的停掉），并回报会话现在的来源。
  assert.deepEqual(await command({ type: 'pose', readings: { absoluteOrientation: [0, 0, 0.7071, 0.7071] } }), { sent: 'pose', sensors: ['absoluteOrientation'] });
  assert.equal(await sourceOf(), 'pose');
  assert.equal(running(), undefined);
  const afterNative = readings.length;
  await until(() => readings.length > afterNative, '姿态的第一条读数');
  assert.deepEqual(readings[afterNative], [0, 0, 0.7071, 0.7071]);

  // 清除：回到引擎的原生传感器。
  await command({ type: 'clear' });
  assert.equal(await sourceOf(), 'native');
  nativeFlows();

  // 轨迹：服务端把轨迹烘成行下发，设备放完回报 ended 并回到原生。
  const before = readings.length;
  await command({ type: 'play', trace: 'guided#nod' });
  assert.equal(running(), undefined); // 紧跟着读：轨迹放完要回到原生，晚一步就读不到「原生已停」了
  assert.equal(await sourceOf(), 'trace');
  await until(() => fromDevice.some((m) => m.type === 'ended'), '轨迹放完的 ended');
  assert.deepEqual(readings.slice(before), [[0, 0, 0, 1], [0.1, 0, 0, 0.995], [0, 0, 0, 1]]);
  assert.deepEqual(fromDevice.find((m) => m.type === 'ended'), { type: 'ended', sensor: 'absoluteOrientation', trace: 'guided' });
  nativeFlows();

  // 故障：下发后设备让这个传感器失败，并把错误报回来；清掉之后状态里不再有故障。
  await command({ type: 'error', sensor: 'absoluteOrientation', error: 'NotReadableError', message: 'boom' });
  assert.deepEqual(failures, ['NotReadableError']);
  assert.deepEqual((await imu.status()).live.state.faults, ['absoluteOrientation']);
  await command({ type: 'clearError' });
  assert.deepEqual((await imu.status()).live.state.faults, []);

  // 服务端的事件记录：hello 变成 connected，state 单独存，设备报来的其余消息原样记下。
  assert.deepEqual((await imu.status()).live.events.map(({ at, ...event }) => event), [
    { type: 'connected', build: plan.build },
    { type: 'session', sensor: 'absoluteOrientation', state: 'start', frequency: 60 },
    { type: 'ended', sensor: 'absoluteOrientation', trace: 'guided' },
    { type: 'error', sensor: 'absoluteOrientation', error: 'NotReadableError', message: 'boom' },
  ]);
  assert.deepEqual(shim.errors, []);
});

test('实时：load 不动正在跑的会话，只给之后新开的', async (t) => {
  const { imu, command } = await startLive(t);
  const open = () => {
    const sensor = new globalThis.AbsoluteOrientationSensor({ frequency: 60 });
    t.after(() => sensor.stop());
    sensor.start();
    return sensor;
  };
  const first = open();
  // 慢放一千倍（约 32 秒）：轨迹放完会回到原生传感器，断言读状态时它一定还没放完，不靠事件循环的调度快慢。
  assert.deepEqual(await command({ type: 'load', trace: 'guided', speed: 0.001 }), { sent: 'load', sensors: ['absoluteOrientation'] });
  const { sessions, traces } = (await imu.status()).live.state;
  assert.deepEqual([sessions.map((s) => s.source), traces], [['native'], ['absoluteOrientation']]);

  first.stop();
  open();
  await command({ type: 'clearError' }); // 没有副作用的命令：只为让设备把此刻的状态报回来
  assert.deepEqual((await imu.status()).live.state.sessions.map((s) => s.source), ['trace']);
});

test('实时：error 带 afterReadings 时，先正常发够条数再失败', async (t) => {
  const { shim, fromDevice, command } = await startLive(t);
  const sensor = new globalThis.AbsoluteOrientationSensor({ frequency: 60 });
  const readings = [];
  const failures = [];
  sensor.addEventListener('reading', () => readings.push([...sensor.quaternion]));
  sensor.addEventListener('error', (event) => failures.push(event.error.name));
  t.after(() => sensor.stop());
  sensor.start();
  await command({ type: 'error', sensor: 'absoluteOrientation', error: 'NotReadableError', message: 'later', afterReadings: 2 });
  assert.deepEqual(failures, [], '还没读够条数，不该失败');

  const [native] = shim.natives.absoluteOrientation;
  for (let i = 1; i <= 3; i += 1) native.reading([0, 0, 0, 1], i);
  assert.equal(readings.length, 2);
  assert.deepEqual(failures, ['NotReadableError']);
  assert.deepEqual(fromDevice.at(-1), { type: 'error', sensor: 'absoluteOrientation', error: 'NotReadableError', message: 'later' });
});

test('旧版本实例：连回来报旧版本，服务端请它退出，它退出并把结果报回来', async (t) => {
  const appDir = await makeApp(t);
  const imu = createImuControl({ appDir, logs: fakeLogs() });
  await imu.setMode({ mode: 'live' });
  const old = await imu.buildPlan({ liveUrl: 'ws://127.0.0.1:1/x' });
  imu.installedAs('live');
  const current = await imu.buildPlan({ liveUrl: 'ws://127.0.0.1:1/x' });
  imu.installedAs('live');
  assert.notEqual(old.build, current.build);
  const shim = await installShim(t, appDir, { mode: old.mode, label: old.label, build: old.build, liveUrl: old.liveUrl }, { websocket: true });

  wire(shim.sockets[0], imu);
  await until(() => shim.lines.some((line) => line.includes('"ev":"exit"')), '设备端的 exit 日志');
  await settle();

  const status = await imu.status();
  assert.equal(status.live.connected, false, '旧版本不算连上');
  assert.deepEqual(status.staleBuilds, [old.build]);
  assert.deepEqual(status.live.events.map(({ at, ...event }) => event), [
    { type: 'retire', build: old.build },
    { type: 'exit', reason: 'replaced', result: 'ok', build: old.build },
  ]);
  assert.deepEqual(shim.errors, []);
});
