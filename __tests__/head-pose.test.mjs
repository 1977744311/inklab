// 手动拨头部姿态的换算：正方向、参考系、重力、角速度，以及写进传感器基线后的行为。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyHeadPose, headPoseAngularVelocity, headPoseGravity, headPoseQuaternion, headPoseReadings,
  normalizeHeadPose, wrapDegrees,
} from '../lib/head-pose.mjs';
import { createSensorCapabilities } from '../lib/caps/sensors.mjs';

const DEG = 180 / Math.PI;
const near = (actual, expected, eps = 1e-3) => assert.ok(Math.abs(actual - expected) < eps, `${actual} ≉ ${expected}`);

/** 用四元数转一个向量（应用侧的常见写法）。 */
function rotate(q, [a, b, c]) {
  const { x, y, z, w } = q;
  const tx = 2 * (y * c - z * b), ty = 2 * (z * a - x * c), tz = 2 * (x * b - y * a);
  return [a + w * tx + y * tz - z * ty, b + w * ty + z * tx - x * tz, c + w * tz + x * ty - y * tx];
}
/** 头部自身坐标下读角度：视线 -Z、右 +X、上 +Y。 */
function localAngles(q) {
  const f = rotate(q, [0, 0, -1]), right = rotate(q, [1, 0, 0]), up = rotate(q, [0, 1, 0]);
  return { yaw: Math.atan2(f[0], -f[2]) * DEG, pitch: Math.asin(f[1]) * DEG, roll: Math.atan2(-right[1], up[1]) * DEG };
}
/** 对着世界水平面读角度（Android 世界系，Z 朝上）：真机读数走的就是这条路。 */
function worldAngles(q) {
  const f = rotate(q, [0, 0, -1]);
  return { head: Math.atan2(f[0], f[1]) * DEG, elev: Math.atan2(f[2], Math.hypot(f[0], f[1])) * DEG };
}

test('摆正是单位四元数，三个角的正方向是右转 / 抬头 / 右耳向下', () => {
  assert.deepEqual(headPoseQuaternion({}), { x: 0, y: 0, z: 0, w: 1 });
  const a = localAngles(headPoseQuaternion({ yaw: 25, pitch: 10, roll: 15 }));
  near(a.yaw, 25); near(a.pitch, 10); near(a.roll, 15);
  near(localAngles(headPoseQuaternion({ yaw: -40 })).yaw, -40);
  near(localAngles(headPoseQuaternion({ pitch: -30 })).pitch, -30);
});

test('device 参考系：摆正是平视正北，偏航和俯仰对着世界水平面读得出来', () => {
  const rest = worldAngles(headPoseQuaternion({}, 'device'));
  near(rest.head, 0); near(rest.elev, 0);
  const turned = worldAngles(headPoseQuaternion({ yaw: 30, pitch: 20, roll: 10 }, 'device'));
  near(turned.head, 30); near(turned.elev, 20);
});

test('重力：摆正落在 +Y，抬头时分到 -Z，右耳向下时分到 -X', () => {
  assert.deepEqual(headPoseGravity({}), { x: 0, y: 9.81, z: 0 });
  const up = headPoseGravity({ pitch: 30 });
  near(up.y, 9.81 * Math.cos(Math.PI / 6)); near(up.z, -9.81 * Math.sin(Math.PI / 6)); near(up.x, 0);
  const tilt = headPoseGravity({ roll: 90 });
  near(tilt.x, -9.81); near(tilt.y, 0);
  assert.deepEqual(headPoseGravity({ yaw: 70 }), { x: 0, y: 9.81, z: 0 }); // 光转头不改重力方向
});

test('角速度：按帧间隔算，方向是眼镜坐标，没动就是 0', () => {
  assert.deepEqual(headPoseAngularVelocity(null, { yaw: 10 }, 16), { x: 0, y: 0, z: 0 });
  assert.deepEqual(headPoseAngularVelocity({ yaw: 10 }, { yaw: 10 }, 16), { x: 0, y: 0, z: 0 });
  const right = headPoseAngularVelocity({ yaw: 0 }, { yaw: 6 }, 100); // 60°/s 向右 = 绕 +Y 负转
  near(right.y, -60 / DEG); near(right.x, 0); near(right.z, 0);
  const nod = headPoseAngularVelocity({ pitch: 0 }, { pitch: -3 }, 50);
  near(nod.x, -60 / DEG);
  const across = headPoseAngularVelocity({ yaw: 179 }, { yaw: -179 }, 100); // 越过正后方只转了 2°
  near(across.y, -20 / DEG);
});

test('normalizeHeadPose 折回偏航、夹住俯仰、容忍脏值', () => {
  assert.equal(wrapDegrees(190), -170);
  assert.deepEqual(normalizeHeadPose({ yaw: 370, pitch: 120, roll: 'x' }), { yaw: 10, pitch: 89, roll: 0 });
});

test('applyHeadPose 立刻改正在跑的会话，并接管放完停住的轨迹', () => {
  let nowMs = 0;
  const timers = [];
  const events = [];
  const api = createSensorCapabilities({
    dispatchEvent: (name, detail) => events.push({ name, detail }),
    now: () => nowMs,
    setTimeout: (fn, ms) => { const t = { at: nowMs + ms, fn }; timers.push(t); return t; },
    clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  const advance = (ms) => {
    const until = nowMs + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0].at > until) break;
      const t = timers.shift(); nowMs = t.at; t.fn();
    }
    nowMs = until;
  };
  const last = (sensor) => events.filter((e) => e.name === `${sensor}.reading`).at(-1)?.detail;

  api.loadTrace('absoluteOrientation', [{ t: 0, x: 0, y: 0, z: 0, w: 1 }, { t: 20, x: 0.1, y: 0, z: 0, w: 0.995 }]);
  api.capabilities.absoluteOrientation.start({ targetId: 't', sessionId: 'o', frequency: 60 });
  api.capabilities.accelerometer.start({ targetId: 't', sessionId: 'a', frequency: 60 });
  advance(200);
  const stalled = events.length;
  advance(200);
  assert.equal(events.filter((e) => e.name === 'absoluteOrientation.reading').length, 2, '轨迹放完就停');
  assert.ok(events.length > stalled, '加速度计的基线会话还在发');

  const pose = { yaw: 20, pitch: -10, roll: 0 };
  const readings = applyHeadPose(api, pose, { takeover: true });
  assert.deepEqual(readings, headPoseReadings(pose));
  advance(100);
  const q = last('absoluteOrientation');
  near(q.x, readings.absoluteOrientation.x); near(q.y, readings.absoluteOrientation.y); near(q.w, readings.absoluteOrientation.w);
  near(last('accelerometer').z, readings.accelerometer.z);
  assert.equal(api.traceState('absoluteOrientation').source, 'baseline');
  assert.ok(api.activeSessions().every((s) => s.running && s.source === 'baseline'));
});
