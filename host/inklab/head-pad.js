// head-pad.js — 模拟器工作台的头部圆盘：把圆盘控件（host/head-pad.js）接到 caps.sensors 的基线上。
//
// 圆盘只改基线（换算在 lib/head-pose.mjs），读数仍由传感器会话按请求频率发。

import { applyHeadPose } from '/host/lib/head-pose.mjs';
import { createHeadPad } from '/host/head-pad.js';
import { $ } from '/host/inklab/dom.js';
import { inputTargets } from '/host/inklab/input.js';
import { evidenceLedger, state } from '/host/inklab/state.js';

let pad = null;
/** 已经写过当前姿态的传感器能力集（引擎重载后是新的一套）。 */
const synced = new WeakSet();

function renderState() {
  const badge = $('head-pose-state');
  const stages = inputTargets();
  if (!stages.length) { badge.textContent = '引擎没在跑'; badge.className = 'pill'; return; }
  const reading = stages.flatMap((st) => st.caps.sensors.activeSessions())
    .filter((s) => s.running && s.source === 'baseline' && s.sensor !== 'magnetometer');
  badge.textContent = reading.length ? `${[...new Set(reading.map((s) => s.sensor))].length} 个传感器在读` : '应用还没开传感器';
  badge.className = `pill ${reading.length ? 'ok' : ''}`;
}

/** 引擎（重新）跑起来后调：圆盘动过的话，把当前姿态补写给新的传感器能力集。 */
export function syncHeadPad() {
  if (pad?.touched()) {
    for (const stage of state.stages) {
      const sensors = stage?.caps?.sensors;
      if (!sensors || synced.has(sensors)) continue;
      applyHeadPose(sensors, pad.pose(), { frame: pad.frame() });
      synced.add(sensors);
    }
  }
  if (pad) renderState();
}

export function wireHeadPad() {
  const root = $('head-pose');
  pad = createHeadPad(root, {
    apply(pose, info) {
      for (const stage of inputTargets()) {
        const sensors = stage.caps?.sensors;
        if (!sensors) continue;
        applyHeadPose(sensors, pose, info); // takeover：一动手就接管还在放轨迹的会话
        synced.add(sensors);
      }
    },
    onRelease: (pose, info) => evidenceLedger.record('fixture.head-pose', { ...info, ...pose }),
    onIdle: renderState,
  });
  renderState();
  // 应用什么时候开、关传感器圆盘不知道，徽标靠低频轮询跟上（不依赖 rAF，后台标签页也准）。
  setInterval(() => { if (root.offsetParent) renderState(); }, 1000);
}
