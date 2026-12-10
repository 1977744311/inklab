// aix-path.test.mjs — 「这个输入是不是 .aix 发布包」各处的判断一致：文件名以 .aix 结尾（不分大小写），且 .aix 前面还有主文件名。
// 只看名字的四处（真机打包 buildPackage、推送时的 IMU 注入、保存即推送、inklab-device）与再确认是文件的两处
// （工程源 createProjectSource、e2e 的输入）都认同一个规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildPackage } from '../lib/node/device-agent.mjs';
import { main as deviceMain } from '../lib/node/device-e2e.mjs';
import { createDeviceService } from '../lib/node/device-service.mjs';
import { main as e2eMain } from '../lib/node/e2e.mjs';
import { createProjectSource } from '../lib/node/project-source.mjs';
import { nullDeviceLogs } from './support/device-logs.mjs';

const MINIMAL_AIX = fileURLToPath(new URL('../fixtures/minimal.aix', import.meta.url));
const AIX_NAMES = ['app.aix', 'APP.AIX', 'App.Aix'];
const OTHER_NAMES = ['app.aix.bak', 'app.aixx', 'app.zip', 'aix', '.aix'];   // 名字恰好叫 .aix 的没有扩展名，不算发布包

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'inklab-aix-path-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function aixCopy(root, name) {
  const path = join(root, name);
  await copyFile(MINIMAL_AIX, path);
  return path;
}

/** 输入是一个文件（名字由用例定），设备操作全走假的 adb。 */
async function deviceServiceFor(t, name, { sleepFn = async () => {} } = {}) {
  const root = await scratch(t);
  const input = join(root, name);
  await writeFile(input, Buffer.from('package'));
  const execute = async (_file, args) => (args[0] === 'devices'
    ? { stdout: 'List of devices attached\nA device model:RG_glasses\n' } : { stdout: '' });
  const service = createDeviceService({ appDir: input, enabled: true, serial: 'A', execute,
    agentConfig: { agentId: 'develop.rokid.inklab.demo', agentName: 'demo', page: 'pages/home/index' },
    outputDir: join(root, 'out'), logStream: nullDeviceLogs(), lockDir: join(root, 'locks'), sleepFn,
    build: async () => { throw new Error('不该走到打包'); } });
  t.after(() => service.close());
  return service;
}

test('buildPackage：名字以 .aix 结尾（不分大小写）就直接用、不调 aiui；别的名字交给 aiui build', async (t) => {
  const root = await scratch(t);
  const md5 = createHash('md5').update(await readFile(MINIMAL_AIX)).digest('hex');
  for (const name of AIX_NAMES) {
    const path = await aixCopy(root, name);
    const pkg = await buildPackage(path, { execute: async () => { throw new Error('给了 .aix 就不该调用 aiui'); } });
    assert.deepEqual([pkg.aixPath, pkg.md5], [path, md5], name);
  }
  for (const name of OTHER_NAMES) {
    const calls = [];
    const path = await aixCopy(root, name);
    await assert.rejects(buildPackage(path, { execute: async (_file, args) => { calls.push(args[0]); throw new Error('stop'); } }), /stop/, name);
    assert.deepEqual(calls, ['build'], name);
  }
});

test('createProjectSource：名字以 .aix 结尾（不分大小写）的文件才是发布包；别的文件都拒绝', async (t) => {
  const root = await scratch(t);
  for (const name of AIX_NAMES) assert.equal((await createProjectSource(await aixCopy(root, name))).type, 'aix', name);
  for (const name of OTHER_NAMES) {
    await assert.rejects(createProjectSource(await aixCopy(root, name)), /工程输入必须是目录或 \.aix 文件/, name);
  }
});

test('e2e：.aix 输入不能 --accept 基线；不是 .aix 的文件不是合法输入', async (t) => {
  const root = await scratch(t);
  for (const name of AIX_NAMES) {
    await assert.rejects(e2eMain([await aixCopy(root, name), '--accept']), /只读发布真相/, name);
  }
  for (const name of OTHER_NAMES) {
    await assert.rejects(e2eMain([await aixCopy(root, name), '--accept']), /输入必须是 AIUI 工程目录或 \.aix/, name);
  }
});

test('推送：模拟 IMU 只能从源码目录打包——.aix 输入直接拒绝（不分大小写）；别的名字走到注入暂存', async (t) => {
  for (const name of AIX_NAMES) {
    const service = await deviceServiceFor(t, name);
    await service.imu.setMode({ mode: 'record' });
    await assert.rejects(service.push(), /模拟 IMU 要从源码目录打包/, name);
  }
  const other = await deviceServiceFor(t, 'app.aix.bak');
  await other.imu.setMode({ mode: 'record' });
  await assert.rejects(other.push(), (err) => !/模拟 IMU 要从源码目录打包/.test(err.message), 'app.aix.bak');
});

test('保存即推送：.aix 输入不排推送（不分大小写）；别的名字照常排', async (t) => {
  for (const [name, queued] of [['app.aix', false], ['APP.AIX', false], ['app.aix.bak', true], ['app', true]]) {
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const service = await deviceServiceFor(t, name, { sleepFn: () => { entered.resolve(); return finish.promise; } });
    await service.select('A');
    const running = service.manual({ command: 'key', value: 'right', waitMs: 10 });
    await entered.promise;
    try {
      assert.equal(service.sourceChanged(), queued, name);
      const ending = service.release();
      finish.resolve();
      await running;
      await ending;
    } finally { finish.resolve(); }
  }
});

test('inklab-device：.aix 输入不读 inklab.config.json（它是个文件）；别的名字与源码目录照常读', async (t) => {
  const root = await scratch(t);
  const adb = join(root, 'fake-adb');
  await writeFile(adb, '#!/bin/sh\ncase "$1" in\n  devices) printf "List of devices attached\\nSN1\\tdevice\\n" ;;\nesac\n');
  await chmod(adb, 0o755);
  const saved = process.env.ADB;
  process.env.ADB = adb;
  t.after(() => { if (saved === undefined) delete process.env.ADB; else process.env.ADB = saved; });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  for (const name of AIX_NAMES) {
    const code = await deviceMain(['info', await aixCopy(root, name), '--serial', 'SN1']);
    assert.ok([0, 2].includes(code), `${name}：info 跑完了（有警告时退出码 2）`);
  }
  await assert.rejects(deviceMain(['info', await aixCopy(root, 'app.aix.bak'), '--serial', 'SN1']), { code: 'ENOTDIR' });
  const dir = join(root, 'srcdir');
  await mkdir(dir);
  await writeFile(join(dir, 'inklab.config.json'), JSON.stringify({ device: { agentId: 'bad' } }));
  await assert.rejects(deviceMain(['info', dir, '--serial', 'SN1']), /device\.agentId/);
});
