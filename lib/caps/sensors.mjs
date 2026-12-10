// sensors.mjs — 传感器四件套的宿主能力（加速度计 / 陀螺仪 / 磁力计 / 绝对姿态）。
//
// 引擎侧只有 start/stop 两个方法，数据不走返回值、全靠 dispatchHostCapabilityEvent 回灌
// （事件与 detail 形状见 contract.mjs）。所以这个模块真正要做的是「按时间发事件」。
//
// 重点不是"能出数"，而是"出的数别骗自己"：
//   - **trace 回放**：把真机录下来的一段样本按**样本自己的时间戳**放回去。Rokid Glasses 实测
//     「请求 60Hz、实际到手约 100Hz、时间戳非等间隔」（研究笔记空白 #5），而计次/幅度这类算法
//     一律靠 timestamp 差值算物理量——用 1000/frequency 造的等间隔假数据会让它们在 InkLab
//     假通过、上真机翻车。回放因此不看请求频率，只看 trace 自己的间隔。
//   - **故障注入**：权限被拒、传感器中途不可读。降级路径不注入就永远测不到。
//
// 静止基线只负责"让流程走通"，不负责还原真机抖动——要真实抖动就去录一条 trace。

import { GRAVITY, SENSOR_AXES, SENSOR_NAMES, isKnownEvent, routeOf } from './contract.mjs';
import { deliveredFrequency, sensorProfile, unsupportedSensor } from './sensor-profiles.mjs';

/** 事件名在契约表里核对一遍：引擎哪天改了名字，只需改 contract.mjs，这里加载即炸。 */
const SENSOR_EVENTS = Object.freeze(Object.fromEntries(SENSOR_NAMES.map((sensor) => {
  const names = Object.freeze({
    activate: `${sensor}.activate`,
    reading: `${sensor}.reading`,
    error: `${sensor}.error`,
  });
  for (const name of Object.values(names)) {
    if (!isKnownEvent(name)) throw new Error(`契约表里没有 ${name}：传感器模块与 contract.mjs 脱节了`);
  }
  return [sensor, names];
})));

/**
 * 静置基线。刻意**不是全 0**：静止的加速度计读到的是重力（约 9.81 落在某一轴），
 * 磁力计读到的是地磁（几十 µT），姿态是单位四元数。全写 0 会让「靠重力判朝向」
 * 「靠模长判静止」这类代码在 InkLab 里假通过。
 */
export const DEFAULT_BASELINES = Object.freeze({
  accelerometer: Object.freeze({ x: 0, y: 0, z: GRAVITY }),
  gyroscope: Object.freeze({ x: 0, y: 0, z: 0 }),
  magnetometer: Object.freeze({ x: 0, y: 25, z: -40 }),
  absoluteOrientation: Object.freeze({ x: 0, y: 0, z: 0, w: 1 }),
});

/** 引擎没给 frequency 时的兜底。 */
export const DEFAULT_FREQUENCY = 60;
/** 频率上限：真机远到不了 1000Hz，这道闸是防手滑写 1e6 把计时器打成死循环。 */
const MAX_FREQUENCY = 1000;

const isSensor = (name) => SENSOR_NAMES.includes(name);
function assertSensor(name) {
  if (!isSensor(name)) throw new Error(`不是传感器命名空间：${name}（可用：${SENSOR_NAMES.join(' / ')}）`);
  return name;
}

/** 会话身份 = 传感器 + targetId + sessionId：同一传感器被开两次是常态，不能按传感器名去重。 */
const sessionKey = (name, route) => `${name}\0${route.targetId}\0${route.sessionId}`;

/** 只认轴清单里的键，且必须是有限数——脏值宁可当没给，也不要变成 NaN 灌进引擎。 */
function pickAxes(name, patch) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  for (const axis of SENSOR_AXES[name]) {
    const v = Number(patch[axis]);
    if (Number.isFinite(v)) out[axis] = v;
  }
  return out;
}

/** noise 支持一个数字（四个传感器同幅）或按传感器给：{ gyroscope: 0.02 }。 */
function normalizeNoise(input) {
  const out = {};
  for (const name of SENSOR_NAMES) {
    const raw = typeof input === 'number' ? input : (input && input[name]);
    const v = Math.abs(Number(raw));
    out[name] = Number.isFinite(v) ? v : 0;
  }
  return out;
}

/**
 * 传感器能力集。
 *
 * @param {object} opts
 * @param {(name: string, detail: object) => void} opts.dispatchEvent
 *        必给。宿主页面里就是 `view.dispatchHostCapabilityEvent`。
 * @param {() => number} [opts.now] 取时钟；reading 的 timestamp 用它。
 * @param {(fn: Function, ms: number) => any} [opts.setTimeout] 注入计时器,测试才能用假钟。
 * @param {(id: any) => void} [opts.clearTimeout]
 * @param {() => number} [opts.rng] 噪声源,注入才能让测试确定。
 * @param {object} [opts.baselines] 覆盖静置基线,按传感器给。
 * @param {number|object} [opts.noise] 基线噪声幅度(峰值),缺省 0。
 * @param {number} [opts.frequency] 引擎没给 frequency 时的兜底。
 * @param {string|object} [opts.profile] 传感器档案（sensor-profiles.mjs）：哪台真机的频率与缺失传感器。
 * @returns {{capabilities: object} & object} capabilities 可直接并进 composeCapabilities。
 */
export function createSensorCapabilities({
  dispatchEvent,
  now = () => Date.now(),
  setTimeout: schedule = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: unschedule = (id) => globalThis.clearTimeout(id),
  rng = Math.random,
  baselines = {},
  noise = 0,
  frequency: fallbackFrequency = DEFAULT_FREQUENCY,
  profile: profileInput = null,
} = {}) {
  const profile = sensorProfile(profileInput);
  if (typeof dispatchEvent !== 'function') {
    throw new TypeError('createSensorCapabilities 需要 dispatchEvent：传感器数据只能靠事件回灌');
  }

  const noiseByName = normalizeNoise(noise);
  const sensors = new Map(SENSOR_NAMES.map((name) => [name, {
    baseline: { ...DEFAULT_BASELINES[name], ...pickAxes(name, baselines[name]) },
    noise: noiseByName[name],
    trace: null,
    fault: null,
  }]));
  const sessions = new Map();

  const jitter = (amp) => (amp > 0 ? (rng() * 2 - 1) * amp : 0);

  // ── 事件回灌 ────────────────────────────────────────────────────────────
  // route 原样带回是硬性要求：detail 少了 targetId/sessionId 引擎直接抛 TypeError。

  const emitActivate = (s) => dispatchEvent(SENSOR_EVENTS[s.name].activate, { ...s.route });

  const emitError = (name, route, fault) => dispatchEvent(SENSOR_EVENTS[name].error, {
    ...route,
    error: String(fault.error || ''),
    message: String(fault.message || ''),
  });

  function traceTimestamp(s, frame) {
    const { frames, speed, wrapGap } = s.trace;
    const firstT = frames[0].t;
    const duration = frames[frames.length - 1].t - firstT;
    const loopGap = wrapGap > 0 ? wrapGap / speed : s.intervalMs;
    const loopSpan = (duration / speed) + loopGap;
    return s.traceEpoch + (s.loops * loopSpan) + ((frame.t - firstT) / speed);
  }

  function emitReading(s) {
    const sensor = sensors.get(s.name);
    const frame = s.trace ? s.trace.frames[s.cursor] : null;
    // trace 的 timestamp 来自录制时间轴，而不是回调真正获得调度的墙钟时刻。浏览器后台
    // 节流会让 setTimeout 迟到；若把迟到量写进样本 timestamp，同一条 trace 的周期、组时长
    // 和计次指标就会随机器负载漂移。墙钟仍由调用时的 now() 维护断流健康状态。
    const detail = {
      ...s.route,
      timestamp: frame ? traceTimestamp(s, frame) : now(),
    };
    for (const axis of SENSOR_AXES[s.name]) {
      // 回放不叠噪声：trace 是真机录下来的真值，再糊一层假噪声就没法用它复现"具体那一次"翻车了。
      detail[axis] = frame ? frame[axis] : sensor.baseline[axis] + jitter(sensor.noise);
    }
    dispatchEvent(SENSOR_EVENTS[s.name].reading, detail);
  }

  // ── 会话推进 ────────────────────────────────────────────────────────────

  /**
   * 下一条 reading 等多久。有 trace 就对准这条样本在回放时间轴上的**绝对时刻**
   * （traceEpoch + 样本相对时间 / speed）减去现在：计时器每次晚到几毫秒也不会累积。
   * 按「上一条之后再等一个间隔」排的话，60Hz 的轨迹在浏览器里实际只放出 ~52Hz，
   * 按 performance.now() 算角速度的识别算法就会看到被放慢的动作。没有 trace 才退回请求周期。
   */
  function delayFor(s) {
    // 静置基线同理：按「开始时刻 + 第 N 条 × 周期」对齐，请求 60Hz 就真给 60Hz。
    if (!s.trace) return s.baseEpoch == null ? s.intervalMs : Math.max(0, s.baseEpoch + (s.readings + 1) * s.intervalMs - now());
    if (s.traceEpoch == null) return 0;
    return Math.max(0, traceTimestamp(s, s.trace.frames[s.cursor]) - now());
  }

  function scheduleNext(s) {
    if (s.trace && s.cursor >= s.trace.frames.length) {
      if (!s.trace.loop) { s.exhausted = true; s.timer = null; return; } // 放完就停，不偷偷回落基线
      // 首尾相接处的间隔由 traceTimestamp 的 loopSpan 给（trace 最后一个真实间隔）：直接 0ms 接回去
      // 会在 wrap 处凭空造出一个采样尖峰，正好骗过峰值检测这类算法。
      s.cursor = 0;
      s.loops += 1;
    }
    s.timer = schedule(() => tick(s), delayFor(s));
  }

  function tick(s) {
    s.timer = null;
    if (sessions.get(s.key) !== s) return; // 已经被 stop/stopAll 掉了
    const fault = sensors.get(s.name).fault;
    if (fault && s.readings >= fault.afterReadings) {
      emitError(s.name, s.route, fault);
      endSession(s);
      return;
    }
    emitReading(s);
    s.readings += 1;
    s.cursor += 1;
    scheduleNext(s);
  }

  function endSession(s) {
    if (s.timer != null) unschedule(s.timer);
    s.timer = null;
    if (sessions.get(s.key) === s) sessions.delete(s.key);
  }

  function readFrequency(args) {
    const raw = Number(args && args.frequency);
    if (!Number.isFinite(raw) || raw <= 0) return fallbackFrequency;
    return Math.min(MAX_FREQUENCY, raw);
  }

  function startSession(name, args) {
    const route = routeOf(args);
    if (!route.targetId || !route.sessionId) {
      // 这两个字段是回灌事件的唯一路由信息，缺了就一条 reading 也发不出去，
      // 与其静默地空转一个计时器，不如当场炸给调用方看。
      throw new TypeError(`${name}.start 缺 targetId/sessionId，事件回灌无处可去`);
    }
    const key = sessionKey(name, route);
    const existing = sessions.get(key);
    if (existing) endSession(existing); // 引擎重开同一路会话时，不能留下两个计时器同时发

    // 真机不按请求频率给：档案里有实测点就照真机的来（没有档案 = 照请求给）。
    const hz = Math.min(MAX_FREQUENCY, deliveredFrequency(profile, name, readFrequency(args)));
    const s = {
      name, route, key,
      frequency: hz,
      intervalMs: 1000 / hz,
      // trace 在 start 这一刻快照：回放中途换带会把时间轴接乱，
      // 想换就重开会话（基线相反，见 setBaseline）。
      trace: sensors.get(name).trace,
      cursor: 0,
      readings: 0,
      loops: 0,
      exhausted: false,
      timer: null,
      traceEpoch: null,
      baseEpoch: null,
    };
    sessions.set(key, s);

    // activate 也走计时器而不是同步发：引擎此刻正 await 着 start() 的返回，
    // 同步回灌等于在引擎的调用栈里重入；真机上 activate 同样是异步到的。
    s.timer = schedule(() => {
      s.timer = null;
      if (sessions.get(key) !== s) return;
      const fault = sensors.get(name).fault || unsupportedSensor(profile, name);
      if (fault && !(fault.afterReadings > 0)) {
        // 权限被拒 / 设备打不开：真机是在 start 阶段就回错误，不会先 activate 再报错。
        emitError(name, route, fault);
        endSession(s);
        return;
      }
      if (s.trace) s.traceEpoch = now();
      else s.baseEpoch = now();
      emitActivate(s);
      scheduleNext(s);
    }, 0);
  }

  function stopSessions(name, args) {
    const route = routeOf(args);
    // 引擎的 stop 请求带 targetId/sessionId；但只带 targetId（会话已被引擎侧回收）时，
    // 保守地把该 target 上这个传感器的会话全停——宁可多停，也不要留下永远没人听的计时器。
    for (const s of [...sessions.values()]) {
      if (s.name !== name) continue;
      if (route.targetId && s.route.targetId !== route.targetId) continue;
      if (route.sessionId && s.route.sessionId !== route.sessionId) continue;
      endSession(s);
    }
  }

  const capabilities = Object.fromEntries(SENSOR_NAMES.map((name) => [name, {
    start: async (args) => startSession(name, args),
    stop: async (args) => stopSessions(name, args),
  }]));

  // ── 控制面（宿主页面 / 测试用，引擎看不见） ──────────────────────────────

  /**
   * 装一条 trace。samples: [{ t, x, y, z(, w) }]，t 是毫秒相对时间戳。
   * 回放按相邻样本的 t 差推进，因此**不要求等间隔**——真机本来就不等间隔。
   */
  function loadTrace(name, samples, { speed = 1, loop = false } = {}) {
    assertSensor(name);
    if (!Array.isArray(samples) || samples.length === 0) {
      throw new TypeError(`${name} 的 trace 至少要有一条样本`);
    }
    const rate = Number(speed);
    if (!Number.isFinite(rate) || rate <= 0) throw new RangeError('speed 必须是正数');

    const sensor = sensors.get(name);
    let previousT = -Infinity;
    const frames = samples.map((sample, i) => {
      const t = Number(sample && sample.t);
      if (!Number.isFinite(t) || t < 0) {
        throw new TypeError(`${name} trace 第 ${i} 条样本缺合法的非负 t（毫秒相对时间戳）`);
      }
      if (t < previousT) throw new RangeError(`${name} trace 第 ${i} 条样本的 t 早于前一条`);
      previousT = t;
      const frame = { t };
      for (const axis of SENSOR_AXES[name]) {
        const v = Number(sample[axis]);
        // 缺轴按基线补而不是补 0：四元数缺 w 补 0 是个非法姿态，
        // 引擎那边照样收下，然后应用算出一堆 NaN 才发现。
        frame[axis] = Number.isFinite(v) ? v : sensor.baseline[axis];
      }
      return frame;
    });
    const wrapGap = frames.length > 1 ? frames[frames.length - 1].t - frames[frames.length - 2].t : 0;

    sensor.trace = { frames, speed: rate, loop: Boolean(loop), wrapGap };
    return { sensor: name, samples: frames.length, speed: rate, loop: Boolean(loop) };
  }

  /** 把一条短动作立即切给正在跑的会话；用于 World Awareness 手势探针。 */
  function playTrace(name, samples, options = {}) {
    const loaded = loadTrace(name, samples, options);
    const trace = sensors.get(name).trace;
    let active = 0;
    for (const s of sessions.values()) {
      if (s.name !== name) continue;
      if (s.timer != null) unschedule(s.timer);
      s.trace = trace;
      s.cursor = 0;
      s.readings = 0;
      s.loops = 0;
      s.exhausted = false;
      s.traceEpoch = now();
      s.timer = null;
      scheduleNext(s);
      active += 1;
    }
    return { ...loaded, activeSessions: active };
  }

  /** 卸掉 trace，回落静置基线。同样只影响之后新开的会话。 */
  function clearTrace(name) {
    sensors.get(assertSensor(name)).trace = null;
  }

  /**
   * 卸掉 trace，并把**正在跑**的会话立刻切回基线（放完停住的也接着发）。
   * 手动拨姿态（lib/head-pose.mjs）用：手一动就该接管，不能等应用重开传感器。
   */
  function useBaseline(name) {
    sensors.get(assertSensor(name)).trace = null;
    let switched = 0;
    for (const s of sessions.values()) {
      if (s.name !== name || !s.trace) continue;
      if (s.timer != null) unschedule(s.timer);
      s.trace = null;
      s.cursor = 0;
      s.readings = 0;
      s.loops = 0;
      s.exhausted = false;
      s.traceEpoch = null;
      s.baseEpoch = now();
      s.timer = null;
      scheduleNext(s);
      switched += 1;
    }
    return switched;
  }

  /** 控制台只需要知道当前装的是静置基线还是哪条 trace，不暴露整份样本副本。 */
  function traceState(name) {
    const trace = sensors.get(assertSensor(name)).trace;
    return trace
      ? { source: 'trace', samples: trace.frames.length, speed: trace.speed, loop: trace.loop }
      : { source: 'baseline', samples: 0, speed: 1, loop: false };
  }

  /**
   * 注入故障。afterReadings=0（缺省）：下一次 start 直接报错、不 activate；
   * 进行中的会话则在下一个采样点报错并停。afterReadings=N：先正常发 N 条再报错。
   *
   * 故障是**粘的**，要 clearError 才好——真机上权限拒绝、设备打不开都是持续状态，
   * 做成一次性会让应用的重试路径"自动痊愈"，正好掩盖要测的那个问题。
   */
  function injectError(name, { error = 'NotReadableError', message = '', afterReadings = 0 } = {}) {
    assertSensor(name);
    const after = Number(afterReadings);
    sensors.get(name).fault = {
      error: String(error),
      message: String(message),
      afterReadings: Number.isFinite(after) && after > 0 ? Math.trunc(after) : 0,
    };
  }

  const clearError = (name) => { sensors.get(assertSensor(name)).fault = null; };

  /**
   * 改静置基线，**对正在跑的会话立即生效**（基线是"此刻的静态值"，边跑边改是它的用法：
   * 比如把眼镜从水平掰到低头）。trace 相反：它是一整条时间轴，中途换会把时间接乱，所以按会话快照。
   */
  function setBaseline(name, patch) {
    const sensor = sensors.get(assertSensor(name));
    sensor.baseline = { ...sensor.baseline, ...pickAxes(name, patch) };
    return { ...sensor.baseline };
  }

  function setNoise(name, amplitude) {
    const sensor = sensors.get(assertSensor(name));
    const v = Math.abs(Number(amplitude));
    sensor.noise = Number.isFinite(v) ? v : 0;
    return sensor.noise;
  }

  /** 当前在跑的会话快照，排查"谁还在发数据"用。 */
  const activeSessions = () => [...sessions.values()].map((s) => ({
    sensor: s.name,
    targetId: s.route.targetId,
    sessionId: s.route.sessionId,
    frequency: s.frequency,
    source: s.trace ? 'trace' : 'baseline',
    readings: s.readings,
    loops: s.loops,
    exhausted: s.exhausted,
    running: s.timer != null,
  }));

  /** 全停。宿主重载引擎时必须调，否则旧计时器会继续往已销毁的 view 发事件。 */
  function stopAll() {
    for (const s of [...sessions.values()]) endSession(s);
  }

  return {
    capabilities,
    profile: () => ({ id: profile.id, label: profile.label }),
    loadTrace,
    playTrace,
    clearTrace,
    useBaseline,
    traceState,
    injectError,
    clearError,
    setBaseline,
    setNoise,
    activeSessions,
    stopAll,
  };
}
