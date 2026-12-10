import test from 'node:test';
import assert from 'node:assert/strict';
import { adbBinary, adbScreencap, adbShell, isAdbSerial, isNetworkSerial, listAdbDevices, parseAdbDevices, soleDeviceSerial } from '../lib/node/adb.mjs';

const WIFI = '192.168.31.229:5555';
const PNG_BYTES = Buffer.from([137, 80, 78, 71, 0, 255, 13, 10]);

function recorder(stdout) {
  const calls = [];
  const execute = async (bin, args, options) => { calls.push({ bin, args, options }); return { stdout }; };
  return { execute, calls };
}

test('adbBinary：环境变量 ADB 优先，没设（或为空）走 PATH 里的 adb', () => {
  assert.equal(adbBinary({}), 'adb');
  assert.equal(adbBinary({ ADB: '' }), 'adb');
  assert.equal(adbBinary({ ADB: '/opt/platform-tools/adb' }), '/opt/platform-tools/adb');
});

test('adbBinary 每次调用都读当前进程环境，不在导入时定死', () => {
  const before = process.env.ADB;
  try {
    process.env.ADB = '/custom/adb';
    assert.equal(adbBinary(), '/custom/adb');
    delete process.env.ADB;
    assert.equal(adbBinary(), 'adb');
  } finally {
    if (before === undefined) delete process.env.ADB; else process.env.ADB = before;
  }
});

test('ADB inventory preserves unauthorized/offline states instead of auto-selecting them', () => {
  const devices = parseAdbDevices('List of devices attached\nA device product:glasses model:RG_glasses transport_id:1\nB unauthorized\nC offline\n');
  assert.deepEqual(devices.map((d) => d.state), ['device', 'unauthorized', 'offline']);
  assert.equal(devices[0].model, 'RG_glasses');
});

test('listAdbDevices：adb devices -l 的全部设备，挑哪些能用留给调用方', async () => {
  const { execute, calls } = recorder('List of devices attached\n* daemon started successfully\nA\tdevice model:RG_glasses\nB\tunauthorized\n');
  const devices = await listAdbDevices(execute);
  assert.deepEqual(devices.map((d) => [d.serial, d.state]), [['A', 'device'], ['B', 'unauthorized']]);
  assert.deepEqual(calls.map((c) => [c.bin, c.args]), [[adbBinary(), ['devices', '-l']]]);
});

test('adbShell：脚本作为一个参数交给设备端 sh，返回 stdout 文本', async () => {
  const { execute, calls } = recorder(Buffer.from('ok\n'));
  assert.equal(await adbShell(execute, 'SN1', 'echo "a b"; getprop x'), 'ok\n');
  assert.deepEqual(calls[0].args, ['-s', 'SN1', 'shell', 'echo "a b"; getprop x']);
  assert.equal(calls[0].bin, adbBinary());
  await adbShell(execute, 'SN1', 'true', { adb: '/x/adb', timeout: 5000 });
  assert.equal(calls[1].bin, '/x/adb');
  assert.equal(calls[1].options.timeout, 5000);
});

test('adbScreencap：adb exec-out screencap -p 的原始字节，一个字节不改', async () => {
  const { execute, calls } = recorder(PNG_BYTES);
  const shot = await adbScreencap(execute, 'SN1');
  assert.ok(Buffer.isBuffer(shot) && shot.equals(PNG_BYTES));
  assert.deepEqual([calls[0].bin, calls[0].args], [adbBinary(), ['-s', 'SN1', 'exec-out', 'screencap', '-p']]);
  assert.equal(calls[0].options.encoding, 'buffer');
});

test('isAdbSerial：字符串，字母、数字与 . _ : -，1–128 个字符；无线序列号都在这个文法里', () => {
  for (const ok of ['Z', 'emulator-5554', 'a.b_c:d-e', WIFI, 'a'.repeat(128)]) assert.equal(isAdbSerial(ok), true, ok);
  for (const bad of ['', 'a'.repeat(129), 'A B', 'A;reboot', 'A$(id)', 'A/B', 'A\n', '设备', 22, null, undefined, {}]) assert.equal(isAdbSerial(bad), false, String(bad));
});

test('同一台眼镜同时连着 USB 和 Wi-Fi：用 Wi-Fi；两台不同的设备就要 --serial', async () => {
  assert.equal(isNetworkSerial(WIFI), true);
  assert.equal(isNetworkSerial('1901092534007858'), false);
  const execute = (id) => async (bin, args) => ({ stdout: args.includes('getprop ro.serialno') ? `${id}\n` : '' });
  const both = [{ serial: '1901092534007858', state: 'device' }, { serial: WIFI, state: 'device' }];
  assert.equal(await soleDeviceSerial(both, { execute: execute('1901092534007858') }), WIFI);
  assert.equal(await soleDeviceSerial(both, { execute: execute('OTHER') }), null);
  assert.equal(await soleDeviceSerial([both[0]]), '1901092534007858');
  assert.equal(await soleDeviceSerial([both[0], { serial: 'SN2', state: 'device' }]), null);
});
