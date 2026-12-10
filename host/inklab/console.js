// console.js — 能力控制台：把页面上的按钮 / 开关接到能力层（传感器、蓝牙、相机、网络、LLM、录屏等）。
// 相机、蓝牙、传感器三块各有自己的面板模块（console-camera/-bluetooth/-sensors.js），这里装配它们与其余较小的块。

import { nextUiTheme } from '/host/lib/ui-preferences.mjs';
import { $, boot, esc } from '/host/inklab/dom.js';
import { evidenceLedger, primaryStage, state } from '/host/inklab/state.js';
import {
  applyControlGroup, applyHintsVisibility, applyInspectorCollapsed, applyUiTheme,
} from '/host/inklab/prefs.js';
import { longPress, snapshotMatrix, wake } from '/host/inklab/input.js';
import {
  buildRunEvidence, refreshBatteryState, refreshCapState, refreshInspector, showPane,
} from '/host/inklab/inspector.js';
import {
  refreshRecordingState, stageRecorder, startStageRecording, stopRecordingTicker, stopStageRecording,
} from '/host/inklab/recording.js';
import { netGuardEnabled } from '/host/inklab/project.js';
import { applyLightingProfile, applyPreviewMode, refreshRuntimeSummary } from '/host/inklab/stage.js';
import { isStarting, selectPreviewEntry, start } from '/host/inklab/lifecycle.js';
import { runScenario, showScenarioDesc } from '/host/inklab/scenarios.js';
import { guard, guardStages } from '/host/inklab/console-kit.js';
import { wireCameraPanel } from '/host/inklab/console-camera.js';
import { wireBluetoothPanel } from '/host/inklab/console-bluetooth.js';
import { wireSensorsPanel } from '/host/inklab/console-sensors.js';

function downloadJson(value, filename) {
  const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function wireConsole() {
  $('theme-toggle').onclick = () => applyUiTheme(nextUiTheme(state.theme));
  $('inspector-toggle').onclick = () => applyInspectorCollapsed(!state.inspectorCollapsed);
  for (const tab of document.querySelectorAll('[data-control-target]')) {
    tab.onclick = () => applyControlGroup(tab.dataset.controlTarget);
  }
  $('hints-toggle').onclick = () => applyHintsVisibility(!state.hintsVisible);
  $('reload').onclick = () => start();
  $('runtime-picks').onchange = async (event) => {
    if (!(event.target instanceof HTMLInputElement)) return;
    const checked = [...$('runtime-picks').querySelectorAll('input:checked')];
    if (!checked.length) {
      event.target.checked = true;
      boot('至少保留一条运行时 lane', 'warn');
      return;
    }
    const ids = checked.map((input) => input.value);
    refreshRuntimeSummary();
    const url = new URL(location.href);
    url.searchParams.set('runtimes', ids.join(','));
    history.replaceState(null, '', url);
    evidenceLedger.record('runtime.selection', { ids });
    const inflight = isStarting();
    if (inflight) await inflight;
    await start();
  };
  // 引擎下拉面板：点外面或按 Esc 收起。
  const runtimeMenu = $('runtime-menu');
  document.addEventListener('pointerdown', (ev) => {
    if (runtimeMenu.open && !runtimeMenu.contains(ev.target)) runtimeMenu.open = false;
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && runtimeMenu.open) runtimeMenu.open = false;
  }, true);
  $('entry-picker').onchange = event => selectPreviewEntry(event.target.value).catch(error => {
    $('entry-picker').value = state.entry?.path || '';
    boot(esc(error.message), 'err');
  });
  $('preview-mode').onchange = () => applyPreviewMode($('preview-mode').value);
  $('lighting-profile').onchange = () => applyLightingProfile($('lighting-profile').value);
  $('mirror').onchange = () => {
    evidenceLedger.record('input.mirror', { enabled: $('mirror').checked });
    refreshInspector();
  };
  $('wake').onclick = () => { wake('inklab'); refreshCapState(); };
  $('long-press').onclick = async () => {
    const button = $('long-press');
    button.disabled = true; // 这一秒是「手指按着」，按完才出唤醒
    try { await longPress(); } catch (err) { boot(`长按：${esc(err && err.message)}`, 'err'); }
    button.disabled = false;
    refreshCapState();
  };
  $('shot').onclick = () => {
    const records = snapshotMatrix(`manual-${state.shots.length}`);
    for (const rec of records) {
      const a = document.createElement('a');
      a.download = `inklab-${rec.stage}-${rec.previewMode}-${rec.lighting}-${rec.at}.png`;
      a.href = rec.dataUrl;
      a.click();
    }
    showPane('evidence');
    refreshInspector();
  };
  $('record').onclick = async () => {
    $('record').disabled = true;
    try {
      if (stageRecorder.active) {
        await stopStageRecording({ download: true });
      } else {
        // 手动录制可以覆盖随后的一段自由操作；不要同时把场景勾选误解成另起第二条录制。
        $('scenario-record').checked = false;
        startStageRecording({ name: 'manual' });
      }
    } catch (err) {
      state.recording = null;
      stopRecordingTicker();
      boot(`录屏失败：${esc(err && err.message)}`, 'err');
    } finally {
      refreshRecordingState();
    }
  };

  wireCameraPanel();
  wireBluetoothPanel();

  $('scenario-pick').onchange = showScenarioDesc;
  $('scenario-run').onclick = () => runScenario();
  $('scenario-clear').onclick = () => {
    $('scenario-out').textContent = '还没跑过。';
    $('scenario-shots').innerHTML = '';
    $('scenario-recordings').innerHTML = '';
    $('scenario-state').textContent = '';
  };
  // 截图缩略图点开看大图（再点收回去）。dataUrl 开不了新标签页（Chrome 拦顶层 data: 导航）。
  $('scenario-shots').onclick = (ev) => {
    if (ev.target instanceof HTMLImageElement) ev.target.classList.toggle('zoom');
  };

  $('inspector-filter').oninput = refreshInspector;
  $('inspector-refresh').onclick = refreshInspector;
  $('evidence-export').onclick = () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    downloadJson(buildRunEvidence(), `inklab-run-${stamp}.json`);
    evidenceLedger.record('artifact.run-json', { filename: `inklab-run-${stamp}.json` });
    refreshInspector();
  };
  $('evidence-clear').onclick = () => {
    evidenceLedger.clear();
    refreshInspector();
  };

  const asrText = () => $('asr-text').value;
  $('asr-say').onclick = guardStages((c) => c.speech.say(asrText()), () => `ASR 注入 final：${esc(asrText())}`);
  $('asr-interim').onclick = guardStages((c) => c.speech.say(asrText(), { interim: true }), () => `ASR 注入 interim：${esc(asrText())}`);
  $('asr-nomatch').onclick = guardStages((c) => c.speech.nomatch(), '已发 nomatch（引擎会补完尾巴）');
  $('asr-endturn').onclick = guardStages((c) => c.speech.endTurn(), '本轮识别已自然收尾（完整尾巴 + end）');
  $('asr-error').onclick = guardStages((c) => c.speech.errorOut('no-speech', 'InkLab 注入'), '已发 error:no-speech');
  $('asr-abort').onclick = guardStages((c) => c.speech.abortMidway(), '已模拟 ASR 中途 abort（真机会这样）');

  $('net-allow-add').onclick = () => {
    const pattern = $('net-allow-pattern').value.trim();
    if (!pattern) return;
    state.allowExternal(pattern);
    $('net-allow-pattern').value = '';
    refreshInspector();
  };
  $('cache-clear').onclick = () => state.clearCache();
  $('net-off').onclick = guardStages((c) => c.net.offline(), '已断网：拦截器 block + connectivity offline');
  $('net-on').onclick = guardStages((c) => c.net.online(), '已恢复联网');
  $('net-guard').checked = netGuardEnabled();
  $('net-guard').dataset.wired = '1'; // 之后 netGuardEnabled() 以这个勾选框为准
  $('net-guard').onchange = guardStages(
    (c) => c.net.guardExternal($('net-guard').checked),
    () => ($('net-guard').checked
      ? '外域出网已挡下（不同源一律 503）'
      : '外域出网已放行——应用里硬编码的线上域名会真的打出去'),
  );
  $('net-log').onclick = guard((c) => {
    const rows = c.net.requests.slice(-12);
    boot(rows.length ? `请求日志（最近 ${rows.length} 条）` : '还没有出网请求（引擎的出网口是 globalThis.fetch）', 'dim');
    for (const r of rows) boot(`  ${esc(r.layer)} ${esc(r.method)} ${esc(r.url)} → ${esc(r.decision)}${r.reason ? ` (${esc(r.reason)})` : ''}`, 'dim');
  });

  wireSensorsPanel();

  const batteryLevel = $('battery-level');
  const batteryCharging = $('battery-charging');
  const refreshBatteryInput = () => {
    $('battery-level-text').textContent = `${batteryLevel.value}%`;
  };
  const injectBattery = (level = Number(batteryLevel.value) / 100, charging = batteryCharging.checked) => {
    batteryLevel.value = String(Math.round(level * 100));
    batteryCharging.checked = Boolean(charging);
    refreshBatteryInput();
    const results = state.stages.map((stage) => ({
      lane: stage.id,
      result: stage.caps.battery.setStatus({
        level,
        charging,
        chargingTime: charging ? Math.max(0, Math.round((1 - level) * 3600)) : null,
        dischargingTime: charging ? null : Math.max(0, Math.round(level * 7200)),
      }),
    }));
    evidenceLedger.record('fixture.battery', { level, charging, results });
    boot(`电池状态已注入 ${Math.round(level * 100)}% · ${charging ? '充电中' : '放电中'} · `
      + `${results.filter((row) => row.result.listeners > 0).length}/${results.length} lane 已订阅`, 'ok');
    refreshBatteryState();
    refreshInspector();
  };
  batteryLevel.oninput = refreshBatteryInput;
  $('battery-apply').onclick = () => injectBattery();
  $('battery-low').onclick = () => injectBattery(0.12, false);
  $('battery-full').onclick = () => injectBattery(1, true);
  refreshBatteryInput();

  $('view-focus').onclick = guard(() => primaryStage().view.focus(), 'view.focus()：能力可用');
  $('view-blur').onclick = guard(() => primaryStage().view.blur(), 'view.blur()：引擎此后会拒掉 ASR（blurred）');
  $('tts-list').onclick = guard((c) => {
    const rows = c.speech.spokenTexts.slice(-10);
    boot(rows.length ? `播报（最近 ${rows.length} 条）` : '应用还没播报过', 'dim');
    for (const t of rows) boot(`  ${esc(t)}`, 'dim');
  });

  // 点完按钮把焦点还回去：否则按钮留着 DOM 焦点，Enter/空格会去按按钮而不是驱动应用。
  // 折叠区的 summary 同理（Enter/空格会把它再收起来）。
  document.addEventListener('click', (ev) => {
    const target = ev.target instanceof Element ? ev.target.closest('button, summary') : null;
    if (target instanceof HTMLElement) target.blur();
  });

  setInterval(refreshCapState, 1000);
}
