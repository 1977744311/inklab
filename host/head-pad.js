// head-pad.js — 头部圆盘控件：用鼠标 / 键盘拨一个头部姿态（偏航 / 俯仰 / 侧倾）。
//
// 模拟器工作台和真机工作台共用：控件只管交互和画面，姿态落到哪里由调用方的 apply 决定
// （模拟器改 caps.sensors 的基线，真机经实时通道下发给调试包）。
// 所有输入（拖动、按键、滚轮、回正）都只改「目标」，由同一个逐帧循环落到姿态上：
// 这样角速度永远按真实的帧间隔算，停手后的下一帧自然归零。

import { normalizeHeadFrame, normalizeHeadPose, PITCH_LIMIT } from '/host/lib/head-pose.mjs';

/** 圆盘边缘代表多少度；拖动按这个比例换算，超出后标记停在边上。 */
const PAD_RANGE_DEG = 60;
const PAD_RADIUS = 92; // 与下面 SVG 的外圈半径一致
const KEY_SPEED = 60;  // 度 / 秒，按住 Shift 三倍
const ROLL_PER_WHEEL_PX = 0.08;
const SPRING_MS = 70;  // 回正的时间常数
const MAX_FRAME_MS = 100;

const KEY_AXES = {
  KeyA: ['yaw', -1], ArrowLeft: ['yaw', -1], KeyD: ['yaw', 1], ArrowRight: ['yaw', 1],
  KeyW: ['pitch', 1], ArrowUp: ['pitch', 1], KeyS: ['pitch', -1], ArrowDown: ['pitch', -1],
  KeyQ: ['roll', -1], KeyE: ['roll', 1],
};
const RESET_KEYS = new Set(['Space', 'Digit0', 'KeyR', 'Escape']);

const MARKUP = `
<div class="head-pad" tabindex="0" role="application" data-captures-keys
  aria-label="头部姿态圆盘：拖动转头和抬头低头，滚轮歪头，聚焦后可用 W A S D Q E"
  title="拖动：转头 / 抬头低头 · 滚轮：歪头 · 双击：回正">
  <svg viewBox="-100 -100 200 200" aria-hidden="true">
    <circle class="pad-rim" r="92"/>
    <circle class="pad-ring" r="46"/>
    <path class="pad-ring" d="M-92 0H92M0 -92V92"/>
    <text class="pad-tick" x="3" y="-49">30°</text>
    <text class="pad-tick" x="3" y="-82">60°</text>
    <g class="pad-glasses">
      <rect x="-25" y="-8" width="21" height="16" rx="5"/>
      <rect x="4" y="-8" width="21" height="16" rx="5"/>
      <path d="M-4 -2Q0 -5 4 -2M-25 -3L-32 -6M25 -3L32 -6"/>
      <circle class="pad-dot" r="1.6"/>
    </g>
  </svg>
</div>
<div class="head-pose-side">
  <dl class="head-readout">
    <div><dt>偏航</dt><dd data-axis="yaw" class="mono">0.0°</dd></div>
    <div><dt>俯仰</dt><dd data-axis="pitch" class="mono">0.0°</dd></div>
    <div><dt>侧倾</dt><dd data-axis="roll" class="mono">0.0°</dd></div>
  </dl>
  <div class="head-row">
    <button type="button" data-role="reset" title="弹回摆正姿态（圆盘上双击或按空格也行）">回正</button>
    <label class="chk" title="松开鼠标或按键后自动弹回摆正，适合比划点头、摇头">
      <input type="checkbox" data-role="spring"> 松手回正
    </label>
  </div>
  <div class="head-row">
    <select data-role="frame" aria-label="姿态参考系" title="姿态四元数用哪种参考系">
      <option value="simulator">摆正 = 单位四元数（模拟器）</option>
      <option value="device">摆正 = 平视，Z 朝上（同真机）</option>
    </select>
  </div>
  <p class="head-keys">点一下圆盘后：<kbd>A</kbd><kbd>D</kbd> 转头 · <kbd>W</kbd><kbd>S</kbd> 抬头低头 · <kbd>Q</kbd><kbd>E</kbd> 歪头 · <kbd>Shift</kbd> 加速 · <kbd>空格</kbd> 回正</p>
</div>`;

const clampPitch = (deg) => Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, deg));
const clampYaw = (deg) => Math.max(-179, Math.min(179, deg));
const fmt = (deg) => `${deg > 0 ? '+' : ''}${deg.toFixed(1)}°`;

/**
 * 在 root（一个 .head-pose 容器）里建一个圆盘。
 *
 * @param {HTMLElement} root
 * @param {object} options
 * @param {(pose, info: {frame, previous, dtMs, takeover}) => void} options.apply
 *        每一帧调一次。previous 是上一帧交出去的姿态（没有就是 null），takeover 表示这是一次新输入的第一帧。
 * @param {(pose, info: {source, frame}) => void} [options.onRelease] 一次拖动 / 按键结束。
 * @param {() => void} [options.onIdle] 姿态停稳（循环停下）时。
 * @param {string} [options.frame] 初始参考系。
 */
export function createHeadPad(root, { apply, onRelease = () => {}, onIdle = () => {}, frame = 'simulator' } = {}) {
  root.classList.add('head-pose');
  root.innerHTML = MARKUP;
  const el = root.querySelector('.head-pad');
  const glasses = root.querySelector('.pad-glasses');
  const readout = Object.fromEntries(['yaw', 'pitch', 'roll'].map((axis) => [axis, root.querySelector(`[data-axis="${axis}"]`)]));
  const spring = root.querySelector('[data-role="spring"]');
  const frameSelect = root.querySelector('[data-role="frame"]');

  const pad = {
    pose: { yaw: 0, pitch: 0, roll: 0 },
    applied: null,        // 上一帧交出去的姿态，算角速度用
    frame: normalizeHeadFrame(frame),
    touched: false,
    keys: new Map(),      // code → 是否按着 Shift
    drag: null,
    springing: false,
    takeover: false,
    raf: 0,
    last: 0,
  };
  frameSelect.value = pad.frame;

  function render() {
    const { yaw, pitch, roll } = pad.pose;
    let x = (yaw / PAD_RANGE_DEG) * PAD_RADIUS;
    let y = (-pitch / PAD_RANGE_DEG) * PAD_RADIUS;
    const reach = Math.hypot(x, y);
    const outside = reach > PAD_RADIUS;
    if (outside) { x *= PAD_RADIUS / reach; y *= PAD_RADIUS / reach; }
    glasses.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${roll.toFixed(1)})`);
    el.classList.toggle('outside', outside);
    readout.yaw.textContent = fmt(yaw);
    readout.pitch.textContent = fmt(pitch);
    readout.roll.textContent = fmt(roll);
  }

  function step(now) {
    pad.raf = 0;
    const dt = Math.min(MAX_FRAME_MS, Math.max(1, now - pad.last));
    pad.last = now;
    const before = pad.applied || pad.pose;
    const next = { ...pad.pose };

    if (pad.drag) {
      next.yaw = clampYaw(pad.drag.yaw);
      next.pitch = clampPitch(pad.drag.pitch);
    }
    for (const [code, fast] of pad.keys) {
      const [axis, sign] = KEY_AXES[code];
      next[axis] += sign * KEY_SPEED * (fast ? 3 : 1) * (dt / 1000);
    }
    if (pad.springing) {
      const keep = Math.exp(-dt / SPRING_MS);
      for (const axis of ['yaw', 'pitch', 'roll']) next[axis] *= keep;
      if (Math.hypot(next.yaw, next.pitch, next.roll) < 0.05) { next.yaw = 0; next.pitch = 0; next.roll = 0; pad.springing = false; }
    }
    pad.pose = normalizeHeadPose(next);

    const moved = pad.pose.yaw !== before.yaw || pad.pose.pitch !== before.pitch || pad.pose.roll !== before.roll;
    apply({ ...pad.pose }, { frame: pad.frame, previous: pad.applied, dtMs: dt, takeover: pad.takeover });
    pad.takeover = false;
    pad.applied = { ...pad.pose };
    render();
    // 停手后还要再走一帧：那一帧姿态没变，角速度才会回到 0。
    if (moved || pad.drag || pad.keys.size || pad.springing) schedule();
    else onIdle();
  }

  function schedule() {
    if (!pad.raf) pad.raf = requestAnimationFrame(step);
  }

  /** 一次输入开始：下一帧带上 takeover，并让循环转起来。 */
  function engage() {
    pad.touched = true;
    pad.takeover = true;
    pad.springing = false;
    if (!pad.raf) pad.last = performance.now();
    schedule();
  }

  /** 一次输入结束：按「松手回正」决定要不要弹回去。 */
  function release(source) {
    if (pad.drag || pad.keys.size) return;
    onRelease({ ...pad.pose }, { source, frame: pad.frame });
    if (spring.checked) pad.springing = true;
    schedule();
  }

  function recenter() {
    engage();
    pad.drag = null;
    pad.springing = true;
  }

  const degPerPx = () => PAD_RANGE_DEG / (el.getBoundingClientRect().width / 2 || PAD_RADIUS);

  el.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    el.setPointerCapture(ev.pointerId);
    el.focus({ preventScroll: true });
    pad.drag = { x: ev.clientX, y: ev.clientY, yaw: pad.pose.yaw, pitch: pad.pose.pitch, yaw0: pad.pose.yaw, pitch0: pad.pose.pitch };
    engage();
    ev.preventDefault();
  });
  el.addEventListener('pointermove', (ev) => {
    if (!pad.drag) return;
    const k = degPerPx();
    pad.drag.yaw = pad.drag.yaw0 + (ev.clientX - pad.drag.x) * k;
    pad.drag.pitch = pad.drag.pitch0 - (ev.clientY - pad.drag.y) * k;
    schedule();
  });
  const endDrag = () => { if (!pad.drag) return; pad.drag = null; release('pointer'); };
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);
  el.addEventListener('dblclick', recenter);

  el.addEventListener('wheel', (ev) => {
    ev.preventDefault(); // 别滚页面
    engage();
    pad.pose = normalizeHeadPose({ ...pad.pose, roll: pad.pose.roll + ev.deltaY * ROLL_PER_WHEEL_PX });
  }, { passive: false });

  // 圆盘有焦点时键盘归它（data-captures-keys：页面上别的全局按键处理看到它要让路）。
  el.addEventListener('keydown', (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (RESET_KEYS.has(ev.code)) { ev.preventDefault(); if (!ev.repeat) recenter(); return; }
    if (!KEY_AXES[ev.code]) return;
    ev.preventDefault();
    const fresh = !pad.keys.has(ev.code);
    pad.keys.set(ev.code, ev.shiftKey);
    if (fresh) engage();
  });
  el.addEventListener('keyup', (ev) => {
    if (pad.keys.delete(ev.code)) release('keyboard');
  });
  el.addEventListener('blur', () => {
    if (!pad.keys.size) return;
    pad.keys.clear(); // 焦点走了收不到 keyup，不能让头一直转下去
    release('keyboard');
  });

  root.querySelector('[data-role="reset"]').onclick = recenter;
  frameSelect.onchange = () => {
    pad.frame = normalizeHeadFrame(frameSelect.value);
    engage();
  };
  render();

  return {
    element: el,
    pose: () => ({ ...pad.pose }),
    frame: () => pad.frame,
    /** 动过没有：没人碰过的圆盘不该去改任何读数。 */
    touched: () => pad.touched,
    /** 外面把读数交还给了别的来源（比如回到真传感器）：圆盘回到没动过的样子，不触发 apply。 */
    reset() {
      if (pad.raf) cancelAnimationFrame(pad.raf);
      Object.assign(pad, { pose: { yaw: 0, pitch: 0, roll: 0 }, applied: null, touched: false, drag: null, springing: false, takeover: false, raf: 0 });
      pad.keys.clear();
      render();
    },
  };
}
