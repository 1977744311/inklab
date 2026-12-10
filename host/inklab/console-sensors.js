// console-sensors.js — 传感器面板：故障注入、合成轨迹与头部手势、工程轨迹库、IMU trace 导入，以及头部拨盘。

import {
  createHeadGestureOrientationTrace, createSquatAccelerometerTrace, parseSensorTraceJson,
} from '/host/lib/sensor-trace.mjs';
import { playTraceInSimulator } from '/host/lib/imu-trace.mjs';
import { loadProjectTrace, pickTrace, projectTraceIds } from '/host/inklab/imu-library.js';
import { wireHeadPad } from '/host/inklab/head-pad.js';
import { $, boot, esc } from '/host/inklab/dom.js';
import { capsOf, evidenceLedger, state } from '/host/inklab/state.js';
import { inputTargets } from '/host/inklab/input.js';
import { refreshCapState, refreshInspector, refreshSensorTraceState } from '/host/inklab/inspector.js';
import { guard, guardStages } from '/host/inklab/console-kit.js';

export function wireSensorsPanel() {
  wireHeadPad();
  $('sensor-inject').onclick = guardStages((c) => c.sensors.injectError($('sensor-pick').value, {
    error: $('sensor-fault').value, message: 'InkLab 注入',
  }), () => `已注入 ${esc($('sensor-pick').value)} 故障：${esc($('sensor-fault').value)}（粘性，要手动清除）`);
  $('sensor-inject-after').onclick = guardStages((c) => c.sensors.injectError($('sensor-pick').value, {
    error: $('sensor-fault').value, message: 'InkLab 注入', afterReadings: 20,
  }), () => `已排队 ${esc($('sensor-pick').value)} 故障：先发 20 条读数再报错`);
  $('sensor-clear').onclick = guardStages((c) => c.sensors.clearError($('sensor-pick').value), '已清除该传感器的故障');
  $('sensor-state').onclick = guard((c) => {
    const rows = c.sensors.activeSessions();
    boot(rows.length ? `传感器活动会话 ${rows.length} 个` : '没有活动的传感器会话（引擎还没调 start）', 'dim');
    for (const r of rows) boot(`  ${esc(r.sensor)} ${r.frequency}Hz ${esc(r.source)} readings=${r.readings}${r.running ? '' : ' (停了)'}`, 'dim');
  });
  $('sensor-pick').onchange = refreshSensorTraceState;
  $('sensor-trace-squat').onclick = guardStages((c) => {
    $('sensor-pick').value = 'accelerometer';
    return c.sensors.loadTrace('accelerometer', createSquatAccelerometerTrace(), {
      loop: $('sensor-trace-loop').checked,
    });
  }, (loaded) => `已装合成深蹲 IMU：${loaded.samples} 帧${loaded.loop ? '，循环' : ''}；下次采集生效`);
  const playHeadGesture = (kind) => {
    $('sensor-pick').value = 'absoluteOrientation';
    const samples = createHeadGestureOrientationTrace(kind);
    const results = state.stages.map((stage) => ({
      lane: stage.id,
      ...stage.caps.sensors.playTrace('absoluteOrientation', samples),
    }));
    const active = results.reduce((sum, row) => sum + row.activeSessions, 0);
    evidenceLedger.record('fixture.head-gesture', { kind, samples: samples.length, results });
    boot(`已注入合成 ${kind} 四元数：${samples.length} 帧 · ${active} 个运行中 World Awareness 会话`,
      active ? 'ok' : 'warn');
    refreshSensorTraceState();
    refreshInspector();
  };
  $('sensor-head-nod').onclick = () => playHeadGesture('nod');
  $('sensor-head-shake').onclick = () => playHeadGesture('shake');
  $('sensor-trace-clear').onclick = guardStages((c) => {
    const sensor = $('sensor-pick').value;
    c.sensors.clearTrace(sensor);
    return sensor;
  }, (sensor) => `${esc(sensor)} 已回到静置基线；下次采集生效`);
  // 工程轨迹（e2e/traces/）：下拉框在用到时按当前工程刷新。
  const refreshTraceLibrary = () => {
    const pick = $('sensor-lib-pick');
    const prev = pick.value;
    const ids = projectTraceIds();
    pick.innerHTML = `<option value="">${ids.length ? '工程轨迹…' : '工程轨迹（无）'}</option>`
      + ids.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join('');
    if (ids.includes(prev)) pick.value = prev;
    const caps = capsOf();
    const profile = caps && caps.sensors.profile ? caps.sensors.profile() : null;
    if (profile) { $('sensor-profile').textContent = profile.id; $('sensor-profile').title = profile.label; }
  };
  $('sensor-lib-pick').onfocus = refreshTraceLibrary;
  $('sensor-lib-pick').onmousedown = refreshTraceLibrary;
  $('sensor-lib-pick').onchange = async () => {
    const seg = $('sensor-lib-segment');
    seg.innerHTML = '<option value="">整条</option>';
    const id = $('sensor-lib-pick').value;
    if (!id) return;
    try {
      const trace = await loadProjectTrace(id);
      seg.innerHTML += trace.segments.map((s) => `<option value="${esc(s.id)}">${esc(s.label || s.id)}（${(s.to - s.from) / 1000 | 0}s）</option>`).join('');
      const sensors = Object.entries(trace.sensors).map(([name, e]) => `${name} ${e.samples.length}`).join(' · ');
      boot(`轨迹 ${esc(id)}：${(trace.durationMs / 1000).toFixed(1)}s · ${esc(sensors)}${trace.device ? ` · ${esc(trace.device.model || '')} ${esc(trace.device.source || '')}` : ''}`, 'dim');
    } catch (err) { boot(`读轨迹失败：${esc(err && err.message)}`, 'err'); }
  };
  $('sensor-lib-play').onclick = async () => {
    const id = $('sensor-lib-pick').value;
    if (!id) { refreshTraceLibrary(); boot('先选一条工程轨迹（e2e/traces/）', 'warn'); return; }
    if (!capsOf()) { boot('引擎还没跑起来', 'warn'); return; }
    try {
      const picked = await pickTrace(id, { segment: $('sensor-lib-segment').value || undefined });
      const rows = inputTargets().map((stage) => playTraceInSimulator(stage.caps.sensors, picked, { loop: $('sensor-trace-loop').checked }));
      const active = Object.values(rows[0] || {}).reduce((sum, r) => sum + (r.activeSessions || 0), 0);
      boot(`已播放 ${esc(id)}${$('sensor-lib-segment').value ? `#${esc($('sensor-lib-segment').value)}` : ''}：`
        + `${Object.keys(picked.sensors).map(esc).join('、')} · ${(picked.durationMs / 1000).toFixed(1)}s · ${active} 个运行中会话`, active ? 'ok' : 'warn');
      refreshSensorTraceState();
    } catch (err) { boot(`播放轨迹失败：${esc(err && err.message)}`, 'err'); }
  };
  setTimeout(refreshTraceLibrary, 1500);
  $('sensor-trace-open').onclick = () => $('sensor-trace-file').click();
  $('sensor-trace-file').onchange = async () => {
    const input = $('sensor-trace-file');
    const file = input.files && input.files[0];
    if (!file) return;
    const caps = capsOf();
    if (!caps) { boot('引擎还没跑起来', 'warn'); input.value = ''; return; }
    try {
      const parsed = parseSensorTraceJson(await file.text(), $('sensor-pick').value);
      const loadedRows = inputTargets().map((stage) => stage.caps.sensors.loadTrace(parsed.sensor, parsed.samples, {
        speed: parsed.speed,
        loop: $('sensor-trace-loop').checked,
      }));
      const loaded = loadedRows[0];
      $('sensor-pick').value = parsed.sensor;
      boot(`已导入 ${esc(file.name)}：${esc(loaded.sensor)} ${loaded.samples} 帧 · ${loaded.speed}×`
        + `${loaded.loop ? ' · 循环' : ''}；下次采集生效 · ${loadedRows.length} lane`, 'ok');
    } catch (err) {
      boot(`IMU trace：${esc(err && err.message)}`, 'err');
    } finally {
      input.value = '';
      refreshCapState();
    }
  };
}
