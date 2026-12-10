// head-pose.mjs — 手动拨头部姿态：把「偏航 / 俯仰 / 侧倾」换成三个传感器此刻该读到的数。
//
// 给工作台的头部圆盘（host/inklab/head-pad.js）和场景里的 lab.imu.pose() 用。数据仍由
// caps/sensors.mjs 的基线会话按请求频率发出，这里只负责改基线——不另造一条发数通道。
//
// 坐标与正方向（和 RG1 实测、现有应用的换算一致）：
//   - 眼镜坐标：X 朝右、Y 朝上、Z 朝后（视线是 -Z）。
//   - yaw 向右转为正，pitch 抬头为正，roll 右耳往下歪为正，单位都是度。
//   - 旋转顺序：先偏航（绕摆正时的竖直轴），再俯仰，最后侧倾。
//
// 姿态四元数有两种参考系：
//   - 'simulator'：摆正 = 单位四元数，和模拟器的静置基线、rebase 过的轨迹接得上（缺省）。
//   - 'device'：Android 世界系（Z 朝上），摆正 = 平视正北，和 RG1 真机读数同一种样子，
//     应用里「对着世界水平面拆角度」的那条路只有这种读数才走得到。
// 加速度计两种参考系下都按「头戴正、重力沿眼镜 -Y」算（静止读到 +Y 约 9.81），陀螺仪是眼镜坐标下的角速度（rad/s）。

import { GRAVITY } from './caps/contract.mjs';

export const HEAD_FRAMES = Object.freeze(['simulator', 'device']);
/** 俯仰到 ±90° 时偏航和侧倾分不开，留一点余量。 */
export const PITCH_LIMIT = 89;

const RAD = Math.PI / 180;
const HALF_SQRT2 = Math.SQRT1_2;
/** 眼镜坐标 → Android 世界系：绕 X 转 +90°（眼镜的上对到世界的 Z，视线对到正北）。 */
const DEVICE_REST = Object.freeze({ x: HALF_SQRT2, y: 0, z: 0, w: HALF_SQRT2 });

const finite = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const round = (value, digits = 6) => { const k = 10 ** digits; return Math.round(value * k) / k || 0; };
/** 角度折回 [-180, 180)。 */
export const wrapDegrees = (deg) => ((((finite(deg) + 180) % 360) + 360) % 360) - 180;

export function normalizeHeadFrame(value) {
  return HEAD_FRAMES.includes(value) ? value : 'simulator';
}

/** 补齐、夹紧一个姿态：偏航折回 ±180，俯仰夹在 ±PITCH_LIMIT，侧倾折回 ±180。 */
export function normalizeHeadPose(pose = {}) {
  return {
    yaw: wrapDegrees(pose.yaw),
    pitch: Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, finite(pose.pitch))),
    roll: wrapDegrees(pose.roll),
  };
}

function multiply(a, b) {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}
const conjugate = (q) => ({ x: -q.x, y: -q.y, z: -q.z, w: q.w });
const axisAngle = (axis, deg) => {
  const half = (deg * RAD) / 2;
  return { x: 0, y: 0, z: 0, w: Math.cos(half), [axis]: Math.sin(half) };
};

/** 相对摆正姿态的旋转（眼镜坐标）。向右转 = 绕 +Y 转负角，右耳往下 = 绕 +Z 转负角。 */
function localQuaternion(pose) {
  const p = normalizeHeadPose(pose);
  return multiply(multiply(axisAngle('y', -p.yaw), axisAngle('x', p.pitch)), axisAngle('z', -p.roll));
}

/** 姿态四元数（absoluteOrientation 的 x/y/z/w）。 */
export function headPoseQuaternion(pose, frame = 'simulator') {
  const local = localQuaternion(pose);
  const q = normalizeHeadFrame(frame) === 'device' ? multiply(DEVICE_REST, local) : local;
  return { x: round(q.x), y: round(q.y), z: round(q.z), w: round(q.w) };
}

/** 静止时加速度计读到的重力反作用力（m/s²，眼镜坐标）。 */
export function headPoseGravity(pose) {
  const q = localQuaternion(pose);
  // 世界的「上」在摆正时就是眼镜的 +Y；转过之后要用逆旋转把它换回眼镜坐标。
  const r = multiply(multiply(conjugate(q), { x: 0, y: GRAVITY, z: 0, w: 0 }), q);
  return { x: round(r.x, 4), y: round(r.y, 4), z: round(r.z, 4) };
}

/** 从 previous 转到 pose 用了 dtMs：这段时间陀螺仪该读到的角速度（rad/s，眼镜坐标）。 */
export function headPoseAngularVelocity(previous, pose, dtMs) {
  const dt = Number(dtMs) / 1000;
  if (!previous || !(dt > 0)) return { x: 0, y: 0, z: 0 };
  let d = multiply(conjugate(localQuaternion(previous)), localQuaternion(pose));
  if (d.w < 0) d = { x: -d.x, y: -d.y, z: -d.z, w: -d.w }; // 走近的那一边
  const sin = Math.hypot(d.x, d.y, d.z);
  if (sin < 1e-9) return { x: 0, y: 0, z: 0 };
  const k = (2 * Math.atan2(sin, d.w)) / sin / dt;
  return { x: round(d.x * k, 5), y: round(d.y * k, 5), z: round(d.z * k, 5) };
}

/** 一个姿态对应的三路读数。给了 previous + dtMs 才有非零角速度。 */
export function headPoseReadings(pose, { frame = 'simulator', previous = null, dtMs = 0 } = {}) {
  return {
    absoluteOrientation: headPoseQuaternion(pose, frame),
    accelerometer: headPoseGravity(pose),
    gyroscope: headPoseAngularVelocity(previous, pose, dtMs),
  };
}

export const HEAD_POSE_SENSORS = Object.freeze(['absoluteOrientation', 'accelerometer', 'gyroscope']);

/**
 * 把姿态写进 caps.sensors 的基线，正在跑的会话下一条读数就是它。
 * takeover=true 时先把还在放轨迹（或放完停住）的会话切回基线——手动拨姿态时轨迹要让位。
 */
export function applyHeadPose(sensorCaps, pose, { frame, previous, dtMs, takeover = false } = {}) {
  const readings = headPoseReadings(pose, { frame, previous, dtMs });
  for (const name of HEAD_POSE_SENSORS) {
    if (takeover) sensorCaps.useBaseline(name);
    sensorCaps.setBaseline(name, readings[name]);
  }
  return readings;
}
