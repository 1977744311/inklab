import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createDeviceMirror, createJpegFramer, mirrorFps, screenrecordCommand, remoteMirrorCleanup } from '../lib/node/device-mirror.mjs';

test('JPEG stream framing survives split markers and multiple frames per chunk', () => {
  const frames = [];
  const framer = createJpegFramer((frame) => frames.push([...frame]));
  framer.push(Buffer.from([0, 1, 0xff]));
  framer.push(Buffer.from([0xd8, 42, 0xff]));
  framer.push(Buffer.from([0xd9, 0xff, 0xd8, 43, 0xff, 0xd9]));
  assert.deepEqual(frames, [[255, 216, 42, 255, 217], [255, 216, 43, 255, 217]]);
});

test('corrupt decoder output cannot accumulate without a limit', () => {
  const framer = createJpegFramer(() => {}, { maxBytes: 8 });
  assert.throws(() => framer.push(Buffer.alloc(9)), /缓冲上限/);
});

test('measured FPS becomes zero on a static/stale stream, never invents a video rate', () => {
  assert.equal(mirrorFps([0, 100, 200, 300], 300), 10);
  assert.equal(mirrorFps([0, 100, 200, 300], 2000), 0);
  assert.equal(mirrorFps([300], 300), 0);
});

test('remote lifecycle only touches the owned PID file and validates all shell path tokens', () => {
  const path = '/data/local/tmp/inklab-mirror-abcd-1234.pid';
  assert.match(screenrecordCommand(path), /--output-format=h264/);
  assert.match(remoteMirrorCleanup(path), /\/proc\/\$p\/comm/);
  assert.doesNotMatch(remoteMirrorCleanup(path), /pkill|killall/);
  assert.throws(() => screenrecordCommand('/tmp/x; reboot'), /invalid/);
});

function fixture(options = {}) {
  const children = [];
  const executions = [];
  const timers = new Map();
  let serial = 0;
  const spawnProcess = (command, args) => {
    const child = new EventEmitter();
    Object.assign(child, { command, args, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: false });
    child.kill = () => { child.killed = true; child.emit('close', 0); return true; };
    children.push(child); return child;
  };
  const mirror = createDeviceMirror({ spawnProcess,
    execute: async (file, args) => { executions.push({ file, args }); return { stdout: '' }; },
    setTimer(fn, ms) { const id = ++serial; timers.set(id, { fn, ms }); return id; },
    clearTimer(id) { timers.delete(id); },
    ...options,
  });
  const res = new EventEmitter();
  res.messages = []; res.writableLength = 0; res.writeHead = (status, headers) => { res.head = { status, headers }; };
  res.write = (line) => { res.messages.push(line); return true; };
  res.end = () => { res.ended = true; res.emit('close'); };
  return { mirror, children, executions, timers, res };
}

test('one continuous capture pipeline publishes actual frames; stop clears both children and remote owner', async () => {
  const { mirror, children, executions, timers, res } = fixture();
  const start = await mirror.start('SN1');
  mirror.subscribe(start.id, res);
  children[1].stdout.write(Buffer.from([0xff, 0xd8, 42, 0xff, 0xd9]));
  assert.equal(mirror.snapshot().status, 'streaming');
  assert.equal(mirror.snapshot().frames, 1);
  assert.equal(children.length, 2, 'no per-frame ADB screencap process');
  assert.ok(res.messages.some((m) => m.startsWith('event: frame')));
  await mirror.stop();
  assert.equal(mirror.snapshot().status, 'stopped');
  assert.ok(children.every((p) => p.killed));
  assert.ok(executions.some((c) => c.args.some((a) => typeof a === 'string' && a.includes('/proc/$p/comm'))));
  assert.equal(timers.size, 0);
  assert.equal(res.ended, true);
});

test('keepAwake：起投屏时立刻发一次亮屏键，之后每 8 秒一次；关掉就一次都不发', async () => {
  const wakes = (executions) => executions.filter((c) => c.args.includes('keyevent'));
  const on = fixture();
  await on.mirror.start('SN1');
  assert.deepEqual(wakes(on.executions).map((c) => c.args), [['-s', 'SN1', 'shell', 'input', 'keyevent', '224']]);
  const tick = [...on.timers.values()].filter((timer) => timer.ms === 8000);
  assert.equal(tick.length, 1, '下一次在 8 秒后');
  tick[0].fn();
  assert.equal(wakes(on.executions).length, 2);
  await on.mirror.stop();
  const off = fixture();
  await off.mirror.start('SN1', { keepAwake: false });
  assert.equal(wakes(off.executions).length, 0);
  assert.equal([...off.timers.values()].some((timer) => timer.ms === 8000), false);
  await off.mirror.stop();
  let busy = true;
  const shared = fixture({ inputBusy: () => busy });
  await shared.mirror.start('SN1');
  assert.equal(wakes(shared.executions).length, 0, '输入通道被场景或操作占着：不插亮屏键');
  busy = false;
  [...shared.timers.values()].find((timer) => timer.ms === 8000).fn();
  assert.equal(wakes(shared.executions).length, 1, '占用结束后下一次照常发');
  await shared.mirror.stop();
});

test('start 只收合法的设备序列号：字母、数字与 . _ : -，1–128 个字符', async () => {
  for (const value of ['', 'a'.repeat(129), 'A B', 'A;reboot', 'A$(id)', 'A/B', 'A\n', '设备', 22, null, undefined, {}]) {
    await assert.rejects(fixture().mirror.start(value), /invalid device serial/, String(value));
  }
  for (const value of ['Z', 'a.b_c:d-e', '192.168.1.5:5555', 'a'.repeat(128)]) {
    const { mirror } = fixture();
    assert.equal((await mirror.start(value)).serial, value);
    await mirror.stop();
  }
});

test('the viewer stream is an event stream: headers, then a state event, then frame events', async () => {
  const { mirror, children, res } = fixture();
  const start = await mirror.start('SN1');
  mirror.subscribe(start.id, res);
  assert.deepEqual(res.head, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store',
      connection: 'keep-alive', 'x-accel-buffering': 'no',
    },
  });
  const state = /^event: state\ndata: (.+)\n\n$/s.exec(res.messages[0]);
  assert.ok(state, res.messages[0]);
  assert.deepEqual(JSON.parse(state[1]), mirror.snapshot());
  children[1].stdout.write(Buffer.from([0xff, 0xd8, 42, 0xff, 0xd9]));
  const frame = res.messages.find((m) => m.startsWith('event: frame'));
  assert.match(frame, /^event: frame\ndata: \{"seq":1,.*"data":"[A-Za-z0-9+/=]+"\}\n\n$/s);
  // 连接已断或慢客户端积压时不再写（最新的帧会赢），恢复后照常写。
  const jpeg = Buffer.from([0xff, 0xd8, 42, 0xff, 0xd9]);
  const sent = res.messages.length;
  for (const [field, value, normal] of [['destroyed', true, false], ['writableEnded', true, false], ['writableLength', 512 * 1024 + 1, 0]]) {
    res[field] = value;
    children[1].stdout.write(jpeg);
    assert.equal(res.messages.length, sent, `${field} 时不写`);
    res[field] = normal;
  }
  children[1].stdout.write(jpeg);
  assert.equal(res.messages.length, sent + 1, '恢复后照常写');
  await mirror.stop();
});

test('closing the last browser stream automatically reclaims the encoder', async () => {
  const { mirror, children, timers, res } = fixture();
  const start = await mirror.start('SN1');
  mirror.subscribe(start.id, res);
  res.emit('close');
  const timer = [...timers.values()].find((t) => t.ms === 2500);
  assert.ok(timer);
  timer.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(mirror.snapshot().status, 'stopped');
  assert.ok(children.every((p) => p.killed));
});

test('decoder/USB failure is surfaced and clears both processes', async () => {
  const { mirror, children, res } = fixture();
  const start = await mirror.start('SN1'); mirror.subscribe(start.id, res);
  children[0].stderr.write('device disconnected'); children[0].emit('close', 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(mirror.snapshot().status, 'error');
  assert.match(mirror.snapshot().error, /device disconnected/);
  assert.ok(children.every((p) => p.killed));
});

test('slow viewers drop frames instead of buffering an old movie', async () => {
  const { mirror, children, res } = fixture();
  const start = await mirror.start('SN1'); mirror.subscribe(start.id, res);
  res.writableLength = 1024 * 1024;
  children[1].stdout.write(Buffer.from([0xff, 0xd8, 42, 0xff, 0xd9]));
  assert.equal(mirror.snapshot().frames, 1);
  assert.equal(res.messages.filter((m) => m.startsWith('event: frame')).length, 0);
  await mirror.stop();
});
