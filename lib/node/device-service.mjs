// device-service.mjs — 真机会话编排：占用锁与设备选择、推包、命令与截图、录像落盘、场景运行、IMU 实时通道。
// 它们共享同一份可变会话状态，所以留在一个闭包里；HTTP 面、OCR、场景装载已拆到 device-http / device-ocr / device-scenarios。
import { existsSync, readFileSync } from 'node:fs';
import { readFile, writeFile, mkdir, chmod, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID, randomBytes } from 'node:crypto';
import { createDeviceDriver, deviceScenarioSupport, DEVICE_CAPABILITIES } from './device-driver.mjs';
import { createDeviceMirror } from './device-mirror.mjs';
import { createVisionOcr } from './device-ocr.mjs';
import { loadDeviceScenarios, writeCompareReport } from './device-scenarios.mjs';
import { acquireDeviceLock, deviceLockOwner } from './device-lock.mjs';
import { adbBinary, adbScreencap, adbShell, exec, isNetworkSerial, listAdbDevices, soleDeviceSerial } from './adb.mjs';
import { sha256Hex } from './hash.mjs';
import { deviceWarnings, readDeviceInfo } from './device-info.mjs';
import { createDeviceLogs, notableLogs } from './device-logs.mjs';
import { GESTURES, KEY_TO_GESTURE, gestureDurationMs, gestureScript, profileById } from './device-input.mjs';
import {
  buildPackage, closeAssistant, firstPageOf, installAgent, listDeveloperAgents, openAgent, projectSlug, readProjectAgent,
  waitForFirstFrame, withDeveloperMode,
} from './device-agent.mjs';
import { createImuControl, imuAgent } from './device-imu.mjs';
import { stageImuBuild } from './imu-build.mjs';
import { readyDevices } from './device-wifi.mjs';
import { isLoopbackHost } from './loopback.mjs';
import { acceptWebSocket } from './ws-lite.mjs';

export function readDeviceConfig(appDir) {
  try { return JSON.parse(readFileSync(join(appDir, 'inklab.device.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return {}; throw error; }
}
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const ADB_KEYS = { left: '21', right: '22', up: '19', down: '20', enter: '66', back: '4', wake: '224' };
export const MAX_DEVICE_RECORDING_BYTES = 64 * 1024 * 1024;
/** 真机层抛给 HTTP 的错误：statusCode 就是响应码（缺省 400），device-http.mjs 的 handler 照着回。 */
export const requestError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export function recordingType(value) {
  const type = String(value || '').split(';')[0].trim().toLowerCase();
  if (!['video/mp4', 'video/webm'].includes(type)) throw requestError('录像只接受 video/mp4 或 video/webm', 415);
  return type;
}

export function pngMetadata(png) {
  if (!Buffer.isBuffer(png) || png.length < 24 || !png.subarray(0, 8).equals(PNG)
    || png.subarray(12, 16).toString() !== 'IHDR') throw new Error('ADB 未返回完整 PNG 头');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20), bytes: png.length,
    sha256: sha256Hex(png) };
}

export function createDeviceService({ appDir, enabled: startEnabled = false, serial: configuredSerial = '',
  outputDir = join(tmpdir(), 'inklab-device-runs'), execute = exec, vision = createVisionOcr(),
  deviceConfig = readDeviceConfig(appDir), profile = deviceConfig.profile || 'generic',
  controlScript = deviceConfig.controlScript && resolve(appDir, deviceConfig.controlScript),
  asrText = deviceConfig.asrText === true, now = Date.now,
  sleepFn = sleep, mirror, agentConfig = {}, runtimeMatcher = null, autoPush = agentConfig.autoPush !== false,
  build = buildPackage, log = () => {}, logStream, hostPort = () => 0, wifiMemory, lockDir, disconnectGraceMs = 5000 } = {}) {
  // 没加 --device 时先不碰 ADB：工作台切到「USB 真机」才调 enable()。
  let enabled = Boolean(startEnabled);
  const token = randomBytes(24).toString('hex');
  const artifacts = new Map();
  const runs = new Map();
  let serial = configuredSerial;
  let operation = null;
  let lease = null;
  let releasing = null;
  let closed = false;
  let viewers = 0;
  let disconnectTimer;
  let cancelled = false;
  const screenMirror = mirror || createDeviceMirror({ execute, now, inputBusy: () => Boolean(operation || releasing) });
  const output = resolve(outputDir);
  const adapterPath = controlScript || resolve(appDir, 'scripts/glasses-control.mjs');
  const hasAdapter = Boolean(controlScript || asrText || existsSync(adapterPath));
  const capabilities = { asrText, ocr: false, wakeAssistant: hasAdapter };
  let info = null; // 选中设备的识别结果：{ serial, at, value }
  let pushEnabled = autoPush;
  let pushState = { status: 'idle' };
  let pushPending = false;
  let lastPage = null;
  const logs = logStream || createDeviceLogs();
  const imu = createImuControl({ appDir, logs, now, mode: agentConfig.imu });
  const reversed = new Set(); // 本次调试做过的 adb reverse，释放眼镜前撤掉

  async function deviceInfo({ force = false } = {}) {
    if (!enabled || !serial) return null;
    if (!force && info && info.serial === serial && now() - info.at < 15000) return info.value;
    const value = await readDeviceInfo({ serial, execute });
    if (serial === value.serial) {
      info = { serial, at: now(), value };
      capabilities.wakeAssistant = hasAdapter || Boolean(value.touchpad);
    }
    return value;
  }
  function projectAgent() {
    try { return { agent: readProjectAgent(appDir, agentConfig) }; } catch (err) { return { error: err.message }; }
  }
  function appPages() {
    try { return JSON.parse(readFileSync(join(appDir, 'app.json'), 'utf8')).pages || []; } catch { return []; }
  }
  /** 在真机上做一个手势：有触控板档案就写原始事件，没有就退回 input keyevent。 */
  async function gesture(chosen, name, { holdMs } = {}) {
    if (!GESTURES.includes(name)) throw new Error(`不支持的手势：${name}`);
    const touchpad = (await deviceInfo())?.touchpad;
    await adbShell(execute, chosen, gestureScript(profileById(touchpad?.profile), name, { path: touchpad?.path, holdMs }),
      { timeout: 15000 + gestureDurationMs(name, { holdMs }) });
    return touchpad ? 'touchpad' : 'keyevent';
  }

  async function devices() {
    if (!enabled) return [];
    return listAdbDevices(execute);
  }
  async function checkedSerial() {
    if (!enabled) throw new Error('真机还没启用：在工作台切到「USB 真机」，或用 --device 启动 InkLab');
    const inventory = await devices();
    const selected = inventory.find((d) => d.serial === serial && d.state === 'device');
    if (!selected) throw new Error('请选择状态为 device 的已授权眼镜；离线或未授权设备不能执行');
    return serial;
  }
  async function command(args) {
    const chosen = await checkedSerial();
    if (!['key', 'say', 'capture', 'wake-assistant', 'gesture'].includes(args.command)) throw new Error('不支持的真机命令');
    if (args.command === 'say' && !capabilities.asrText) throw new Error('当前工程没有 ASR 文本调试适配器');
    if (args.command === 'say' && (typeof args.value !== 'string' || !args.value.trim()
      || Buffer.byteLength(args.value, 'utf8') > 180)) throw new Error('ASR 文本必须为 1–180 UTF-8 字节');
    if (args.command === 'key' && (typeof args.value !== 'string' || !Object.hasOwn(ADB_KEYS, args.value))) throw new Error('不支持的按键');
    const waitMs = args.waitMs == null ? (args.command === 'say' ? 6000 : 900) : Number(args.waitMs);
    if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > 60000) throw new Error('waitMs 必须为 0–60000');
    let receipt;
    const touchpad = args.command === 'gesture' || args.command === 'key' || args.command === 'wake-assistant'
      ? (await deviceInfo())?.touchpad : null;
    if (args.command === 'gesture' || (touchpad && (args.command === 'key' || args.command === 'wake-assistant'))) {
      // 真触控板手势：方向键、确认、返回按触控板上对应的手势做；长按唤醒不再需要应用适配器。
      const name = args.command === 'gesture' ? args.value
        : args.command === 'wake-assistant' ? 'long-press' : KEY_TO_GESTURE[args.value];
      const via = await gesture(chosen, name, { holdMs: args.holdMs });
      if (waitMs) await sleepFn(waitMs);
      if (args.capturePath) {
        await writeFile(args.capturePath, await adbScreencap(execute, chosen));
      }
      receipt = { dispatched: true, note: via === 'touchpad' ? `触控板手势 ${name}` : `input keyevent（没有触控板档案）· ${name}` };
    } else if (hasAdapter) {
      const cliArgs = [adapterPath, args.command];
      if (args.command === 'say' || args.command === 'key') cliArgs.push(args.value);
      cliArgs.push('--serial', chosen, '--wait-ms', String(waitMs));
      if (args.capturePath) cliArgs.push('--capture', args.capturePath);
      const { stdout } = await execute(process.execPath, cliArgs, { timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
      receipt = JSON.parse(stdout);
    } else {
      const adb = adbBinary();
      if (args.command === 'wake-assistant') throw new Error('当前工程没有真机长按唤醒适配器');
      if (args.command === 'capture' && !args.capturePath) throw new Error('请通过截图接口截取真机原图');
      if (args.command === 'key') await execute(adb, ['-s', chosen, 'shell', 'input', 'keyevent', ADB_KEYS[args.value]], { timeout: 10000 });
      if (waitMs) await sleepFn(waitMs);
      if (args.capturePath) {
        await writeFile(args.capturePath, await adbScreencap(execute, chosen));
      }
      receipt = { dispatched: true };
    }
    if (receipt.dispatched !== true) throw new Error('ADB 控制脚本未确认命令发送完成');
    return { serial: chosen, command: args.command, dispatched: receipt.dispatched === true,
      resultVerified: false, at: now(), note: receipt.note };
  }
  async function capture(name = 'screen', { ocr = false, runId = 'manual' } = {}) {
    const id = randomUUID();
    const dir = join(output, runId);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${id}.png`);
    await command({ command: 'capture', waitMs: 0, capturePath: path });
    const data = await readFile(path);
    const meta = pngMetadata(data);
    const screenshot = { id, name: String(name).slice(0, 120), at: now(), serial,
      ...meta, source: 'adb-raw-png', modified: false, file: path,
      url: `/api/device/artifact/${id}` };
    if (ocr) screenshot.ocr = await vision.read(path);
    artifacts.set(id, { path, type: 'image/png' });
    return screenshot;
  }
  async function saveRecording(data, contentType) {
    if (!enabled) throw requestError('真机还没启用：在工作台切到「USB 真机」，或用 --device 启动 InkLab', 403);
    const mimeType = recordingType(contentType);
    if (!Buffer.isBuffer(data) || !data.length) throw requestError('录像为空');
    if (data.length > MAX_DEVICE_RECORDING_BYTES) throw requestError('录像超过 64 MiB', 413);
    const validHeader = mimeType === 'video/mp4'
      ? data.length >= 12 && data.subarray(4, 8).toString() === 'ftyp'
      : data.length >= 4 && data.readUInt32BE(0) === 0x1a45dfa3;
    if (!validHeader) throw requestError('录像容器头与 Content-Type 不匹配');
    const id = randomUUID();
    const filename = `inklab-real-glasses-${id}.${mimeType === 'video/mp4' ? 'mp4' : 'webm'}`;
    const dir = join(output, 'recordings');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    const path = join(dir, filename);
    try { await writeFile(path, data, { flag: 'wx', mode: 0o600 }); }
    catch (err) {
      if (err.code !== 'EEXIST') await rm(path, { force: true }).catch(() => {});
      throw err;
    }
    const result = { id, filename, path, url: `/api/device/artifact/${id}`, bytes: data.length,
      sha256: sha256Hex(data), mimeType,
      source: 'browser-mediarecorder', at: now() };
    artifacts.set(id, { path, type: mimeType, filename });
    return result;
  }
  function hardwareId(transport, device) {
    // 无线地址可以变，同一副眼镜也可同时出现在两个传输上。无线取不到硬件号时不能安全占用。
    if (device?.hardwareSerial && device.hardwareSerial !== 'unknown') return device.hardwareSerial;
    return transport.includes(':') || transport.includes('._tcp') ? null : transport;
  }
  async function claim(agentId) {
    await checkedSerial();
    const id = hardwareId(serial, await deviceInfo({ force: isNetworkSerial(serial) }));
    if (!id) throw new Error('读不到眼镜的硬件序列号，请重新连接或选用 USB 连接后再开始调试');
    if (lease) {
      if (lease.device !== id || (agentId && lease.owner.agentId !== agentId)) {
        throw requestError('要更换调试的眼镜或智能体，请先释放真机', 409);
      }
      return;
    }
    lease = acquireDeviceLock(id, { project: resolve(appDir), agentId: agentId || projectAgent().agent?.agentId }, lockDir);
    if (viewers) logs.start(serial);
  }
  async function dropLease() {
    pushPending = false;
    const held = lease;
    if (!held) return false;
    lease = null;
    try {
      if (!viewers || closed) logs.stop();
      imu.close();
      await screenMirror.stop();
      for (const port of reversed) {
        await execute(adbBinary(), ['-s', serial, 'reverse', '--remove', `tcp:${port}`], { timeout: 5000 }).catch(() => {});
      }
      reversed.clear();
    } finally { held.release(); }
    return true;
  }
  function release() {
    if (releasing) return releasing;
    pushPending = false;
    cancelled = true;
    releasing = (async () => {
      await operation?.catch(() => {});
      return { released: await dropLease() };
    })().finally(() => { releasing = null; });
    return releasing;
  }
  function exclusive(action, { acquire = true, agentId } = {}) {
    if (closed || releasing || operation) return Promise.reject(requestError('真机正在执行另一个操作或结束调试', 409));
    const previous = lease;
    cancelled = false;
    operation = (async () => {
      try {
        if (acquire) await claim(agentId);
        if (closed || releasing) throw requestError('正在结束真机调试', 409);
        return await action();
      } catch (err) {
        if (!previous && lease) await dropLease();
        throw err;
      }
    })().finally(() => { operation = null; drainPending(); });
    return operation;
  }
  async function status() {
    const ocr = enabled ? await vision.status() : { available: false };
    capabilities.ocr = ocr.available;
    let inventory = [];
    let error = null;
    try { inventory = await devices(); } catch (err) { error = err.message; }
    let device = null;
    let deviceError = null;
    try { device = await deviceInfo(); } catch (err) { deviceError = `读取设备信息失败：${err.message}`; }
    const { agent, error: agentError } = projectAgent();
    const id = enabled && serial && hardwareId(serial, device);
    const lock = { owned: Boolean(lease), owner: lease?.owner || (id ? deviceLockOwner(id, lockDir) : null) };
    return { enabled, token, serial, devices: inventory, busy: Boolean(operation || releasing), lock, profile, capabilities: { ...capabilities },
      device, deviceError, warnings: device ? deviceWarnings(device) : [],
      runtimeMatch: device?.ink?.version && runtimeMatcher ? runtimeMatcher(device.ink.version) : null,
      agent, agentError, pages: appPages(), push: { ...pushState, auto: pushEnabled, pending: pushPending },
      imu: { settings: imu.settings(), recording: imu.recorder.stats() }, logStream: logs.state?.() || null,
      capabilityLevels: DEVICE_CAPABILITIES, ocr, outputDir: output, error,
      recentRuns: [...runs.values()].slice(-10).reverse().map((r) => ({ id: r.id, scenarioId: r.scenarioId, status: r.status })),
      mirror: screenMirror.snapshot(),
      startup: '连上眼镜后，点「开始调试」或「推到真机」占用眼镜。调试期间可以保存即推送，用完点「释放真机」。' };
  }
  async function scenarios() {
    const list = await loadDeviceScenarios(appDir);
    return list.map((scene) => ({ ...scene, support: scene.error
      ? { supported: false, reasons: [scene.error] } : deviceScenarioSupport(scene, capabilities) }));
  }
  function startRun(id) {
    const started = Promise.withResolvers();
    exclusive(() => runScenario(id, started.resolve)).catch(started.reject);
    return started.promise;
  }
  async function runScenario(id, onStarted) {
    const scene = (await loadDeviceScenarios(appDir)).find((s) => s.id === id);
    if (!scene) throw new Error('没有这个真机场景');
    const runId = `${new Date(now()).toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
    if (serial) logs.start(serial);
    const logMark = logs.mark();
    const current = { id: runId, scenarioId: id, status: 'running', events: [], report: null };
    runs.set(runId, current);
    const driver = createDeviceDriver({ command,
      capture: (name, opts) => capture(name, { ...opts, runId }), capabilities,
      now, sleep: sleepFn, shouldStop: () => cancelled,
      onStep: (event) => { current.events.push(event); },
    });
    onStarted({ id: runId, status: current.status });
    try {
      const report = await driver.runScenario(scene);
      current.report = { ...report, id: runId, serial, profile, logs: notableLogs(logs.since(logMark), 200),
        package: { verification: 'not-observed-by-inklab', note: '本机源码不证明眼镜已安装同一包；以实际设备安装日志或人工核验为准' } };
      const directory = join(output, runId);
      await mkdir(directory, { recursive: true });
      if (scene.source === 'project-simulator' && report.shots?.length) {
        const compare = await writeCompareReport({ appDir, scenarioId: scene.id, title: scene.title, shots: report.shots, directory });
        const id = randomUUID();
        artifacts.set(id, { path: compare.file, type: 'text/html; charset=utf-8' });
        current.report.compare = { ...compare, url: `/api/device/artifact/${id}` };
      }
      const path = join(directory, 'run.json');
      await writeFile(path, JSON.stringify(current.report, null, 2));
      current.reportFile = path;
      current.status = report.status;
    } catch (err) {
      current.status = 'failed';
      current.error = err.message;
    }
  }
  function run(id) {
    const current = runs.get(id);
    if (!current) throw new Error('没有这个运行记录');
    return { ...current };
  }
  /**
   * 推到真机：打包 → 安装调试包 → 关掉助手（回收旧实例）→ 打开（还被挡着就做真双击让它退下，最多 4 次）→ 等第一帧 → 截图。
   * 关掉助手这一步：旧实例退回卡片后会一直在后台跑，只有助手整个关掉才销毁，所以每次推之前先关。
   * 全程独占设备；开发者模式按借用处理，用完恢复。
   */
  async function pushNow({ page, trigger = 'manual' } = {}) {
    const chosen = await checkedSerial();
    const { agent: baseAgent, error } = projectAgent();
    if (error) throw new Error(error);
    const imuMode = imu.settings().mode;
    const agent = imuAgent(baseAgent, imuMode);
    const target = page || lastPage || agentConfig.page || appPages()[0];
    if (!target) throw new Error('app.json 里没有页面，不知道打开哪一页');
    const started = now();
    const stage = (name) => { pushState = { ...pushState, stage: name }; log(`[device] ${name}`); };
    pushState = { status: 'running', trigger, startedAt: started, stage: '打包', agentId: agent.agentId, page: target, imu: imuMode };
    logs.start(chosen);
    const logMark = logs.mark();
    let pkg = null;
    let staged = null;
    try {
      const port = hostPort();
      const plan = await imu.buildPlan({ liveUrl: port ? imu.liveUrl(port) : '' });
      if (plan) {
        if (/\.aix$/i.test(appDir)) throw new Error('模拟 IMU 要从源码目录打包，.aix 包没法注入');
        stage('注入模拟 IMU');
        staged = await stageImuBuild(appDir, plan);
        pkg = await build(staged.dir, { execute, log: () => {}, name: projectSlug(appDir), debugBuild: true });
      } else {
        pkg = await build(appDir, { execute, log: () => {} });
      }
      if (imuMode === 'live') {
        // 眼镜上的 127.0.0.1:<port> 经 USB 转到这台电脑上的 InkLab。
        await execute(adbBinary(), ['-s', chosen, 'reverse', `tcp:${port}`, `tcp:${port}`], { timeout: 10000 });
        reversed.add(port);
      }
      stage('安装');
      const result = await withDeveloperMode(execute, chosen, async () => {
        const installed = await installAgent({ execute, serial: chosen, aixPath: pkg.aixPath, md5: pkg.md5, agent, wait: sleepFn });
        await adbShell(execute, chosen, 'input keyevent 224');
        const touchpad = (await deviceInfo())?.touchpad;
        stage('关掉助手，回收旧实例');
        const reclaimed = await closeAssistant({ execute, serial: chosen, touchpad, wait: sleepFn });
        stage('打开');
        const opened = await openAgent({ execute, serial: chosen, agentId: agent.agentId, page: target, wait: sleepFn,
          bringToFront: true, touchpad });
        if (opened.presented) {
          stage('等第一帧');
          opened.firstFrame = await waitForFirstFrame({ execute, serial: chosen, agentId: agent.agentId, since: opened.since, wait: sleepFn });
        }
        return { installed, reclaimed, opened };
      });
      lastPage = target;
      stage('截图');
      await sleepFn(600);
      // 黑屏或只有系统提示的帧很小（实测 3–8 KB，画出来的画面 40 KB 起）：还没画出来就再等等重拍。
      let screenshot = await capture(`push-${agent.agentId}`, { runId: 'push' });
      for (let i = 0; i < 6 && result.opened.presented && screenshot.bytes < 12000; i += 1) {
        await sleepFn(800);
        screenshot = await capture(`push-${agent.agentId}`, { runId: 'push' });
      }
      imu.installedAs(imuMode);
      pushState = { status: result.opened.presented ? 'done' : 'queued', trigger, startedAt: started, finishedAt: now(),
        agentId: agent.agentId, agentName: agent.agentName, page: target, md5: pkg.md5, bytes: pkg.bytes, imu: imuMode,
        ...(staged ? { injected: staged.transformed } : {}),
        installed: { fileMd5: result.installed.fileMd5, outcome: result.installed.outcome, publishState: result.installed.publishState },
        reclaimed: result.reclaimed, opened: result.opened, screenshot, logs: notableLogs(logs.since(logMark), 30),
        note: [result.reclaimed.note, result.opened.note].filter(Boolean).join('；')
          || '本机调试安装（开发者接口 apply，和 aix install 同一协议），不代表 Studio 已发布' };
      return pushState;
    } catch (err) {
      pushState = { status: 'failed', trigger, startedAt: started, finishedAt: now(), agentId: agent.agentId, page: target,
        stage: pushState.stage, error: err.message };
      throw err;
    } finally {
      await pkg?.cleanup?.().catch(() => {});
      await staged?.cleanup?.().catch(() => {});
    }
  }
  function drainPending() {
    if (!pushPending || !pushEnabled || !lease || operation || releasing || closed || disconnectTimer) return;
    pushPending = false;
    exclusive(() => pushNow({ trigger: 'save' }), { agentId: projectAgent().agent?.agentId }).catch((err) => log(`[device] 保存即推送失败：${err.message}`));
  }
  /**
   * 启用真机：工作台切到「USB 真机」时调（--device 启动的一开始就启用了）。之后才碰 ADB。
   * 还没选设备就自动选：只连着一副眼镜时选它，同一副眼镜 USB 和 Wi-Fi 都连着时选 Wi-Fi（录制中途好拔线）；
   * adb 服务重启后忘了的无线连接，按 inklab-device wifi 记下的地址连回来。连着几副不同的眼镜就让人选。
   */
  async function enable() {
    if (!enabled) { enabled = true; log('[inklab] 真机已启用（工作台切到了 USB 真机）'); }
    if (!serial && !operation && !closed) {
      try {
        const { ready } = await readyDevices({ execute, file: wifiMemory });
        const sole = ready.length ? await soleDeviceSerial(ready, { execute }) : null;
        if (sole && !serial) { serial = sole; info = null; log(`[inklab] 自动选中眼镜 ${sole}`); }
      } catch { /* adb 不可用等：status() 会把错误带给页面 */ }
    }
    return status();
  }
  /** 源码变了：开着「保存即推送」就排一次推送；正忙就等手头的操作结束再推（多次保存合成一次）。 */
  function sourceChanged() {
    if (!lease || closed || releasing || !pushEnabled || /\.aix$/i.test(appDir)) return false;
    if (lease.owner.agentId !== projectAgent().agent?.agentId) return false;
    pushPending = true;
    drainPending();
    return true;
  }

  return { token, status, enable, scenarios, run, startRun, artifacts, saveRecording, sourceChanged, release,
    acquire: () => exclusive(() => lease.owner),
    push(args = {}) { return exclusive(() => pushNow({ page: args.page }), { agentId: projectAgent().agent?.agentId }); },
    async open(args = {}) {
      return exclusive(async () => {
        const chosen = await checkedSerial();
        const { agent: project, error } = projectAgent();
        if (error && !args.agentId) throw new Error(error);
        const agent = project || { agentId: '' };
        const other = args.agentId && args.agentId !== agent.agentId;
        const page = args.page || (other ? await firstPageOf({ execute, serial: chosen, agentId: args.agentId })
          : lastPage || agentConfig.page || appPages()[0]);
        return withDeveloperMode(execute, chosen, async () => {
          await adbShell(execute, chosen, 'input keyevent 224');
          const touchpad = (await deviceInfo())?.touchpad;
          const target = args.agentId || agent.agentId;
          const reclaimed = await closeAssistant({ execute, serial: chosen, touchpad, wait: sleepFn });
          const opened = await openAgent({ execute, serial: chosen, agentId: target, page, wait: sleepFn, bringToFront: true, touchpad });
          if (!other) lastPage = page;
          return { ...opened, page, reclaimed, ...(reclaimed.note && !opened.note ? { note: reclaimed.note } : {}) };
        });
      }, { agentId: args.agentId || projectAgent().agent?.agentId });
    },
    /** 退出：把助手整个关掉回到桌面，助手里的实例（包括推送留下的旧实例）一起销毁。 */
    exit() {
      return exclusive(async () => {
        const result = await closeAssistant({ execute, serial: await checkedSerial(), touchpad: (await deviceInfo())?.touchpad, wait: sleepFn });
        if (result.closed) await dropLease();
        return { left: result.closed, ...result,
          ...(result.closed ? { note: result.already ? '助手本来就没开' : `已关掉助手，销毁了 ${result.dropped} 个实例` } : {}) };
      });
    },
    async agents() { return listDeveloperAgents({ execute, serial: await checkedSerial() }); },
    setAutoPush(value) { pushEnabled = value === true; if (!pushEnabled) pushPending = false; return { auto: pushEnabled }; },
    info: (options) => deviceInfo(options),
    mirror: {
      start(options) { return exclusive(() => screenMirror.start(serial, options)); },
      stop: () => screenMirror.stop(), snapshot: () => screenMirror.snapshot(),
      subscribe: (id, res) => screenMirror.subscribe(id, res),
    },
    select(value) {
      return exclusive(async () => {
        if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) throw new Error('无效设备序列号');
        const inventory = await devices();
        if (!inventory.some((d) => d.serial === value && d.state === 'device')) throw new Error('设备未连接或尚未授权 USB 调试');
        if (value !== serial) {
          if (lease) {
            const next = await readDeviceInfo({ serial: value, execute });
            if (lease.device === hardwareId(value, next)) await screenMirror.stop();
            else await dropLease();
          }
          logs.stop();
          serial = value;
          info = null;
          if (viewers) logs.start(serial);
        }
        return { serial };
      }, { acquire: false });
    },
    manual(args) { return exclusive(() => command(args)); },
    screenshot(name, options) { return exclusive(() => capture(name, options)); },
    cancel() { cancelled = true; return { requested: true, note: '当前 ADB 命令结束后停止，不执行后续步骤' }; },
    logs: {
      subscribe(res) {
        if (closed) throw requestError('真机服务已关闭', 409);
        clearTimeout(disconnectTimer);
        disconnectTimer = null;
        viewers += 1;
        // 刷新页面、在真机 / 并排视图间切换会重连；只有最后一个真机页离开才结束会话。
        res.once('close', () => {
          viewers -= 1;
          if (viewers || closed) return;
          disconnectTimer = setTimeout(() => {
            disconnectTimer = null;
            if (lease || operation) release().catch((err) => log(`[device] 释放真机失败：${err.message}`));
            else logs.stop();
          }, disconnectGraceMs);
          disconnectTimer.unref();
        });
        if (serial) logs.start(serial);
        logs.subscribe(res);
        drainPending();
      },
      recent: (n) => logs.recent(n),
    },
    imu: {
      status: () => imu.status(),
      traces: () => imu.listTraces(),
      setMode: (args) => imu.setMode(args),
      /** 开始收录制行（录制模式的包已经装好、应用开着时）。 */
      listen() { return exclusive(() => { logs.start(serial); return imu.recorder.stats(); }); },
      save: (args) => imu.saveRecording(args),
      followGuided: () => imu.followGuided(),
      mark: (label) => imu.mark(label),
      clear: () => imu.clearRecording(),
      live(command) {
        // 头部圆盘的姿态每秒几十条，只走已经连着的实时通道、不碰 adb：不排进「一次一个操作」里，
        // 不然截图、推送进行中拖一下圆盘就是一串 409。占用仍然要有（实时通道本来就只在占用期间连得上）。
        if (command?.type === 'pose') {
          if (!lease || releasing || closed) return Promise.reject(requestError('还没有接管真机', 409));
          return imu.sendLive(command);
        }
        return exclusive(() => imu.sendLive(command));
      },
      /** serve.mjs 的 upgrade：真机调试包经 adb reverse 连进来。只认本机地址和本次会话的令牌。 */
      upgrade(req, socket, head, url) {
        const token = url.pathname.slice('/api/device/imu/live/'.length);
        if (!lease || releasing || closed || token !== imu.token || !isLoopbackHost(req.headers.host)) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          return;
        }
        const conn = acceptWebSocket(req, socket, head);
        if (conn) imu.attachLive(conn);
      },
      loadTrace: (name) => imu.loadTrace(name),
    },
    async close() {
      closed = true;
      clearTimeout(disconnectTimer);
      await release();
      logs.close();
    },
  };
}
