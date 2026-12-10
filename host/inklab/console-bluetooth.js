// console-bluetooth.js — 蓝牙面板：模式与授权、适配器开关、通知注入与 trace 回放、调用日志。

import {
  BLUETOOTH_MODES, bluetoothModeFromSearch, normalizeBluetoothMode,
} from '/host/lib/bluetooth-mode.mjs';
import { parseBluetoothBytes, parseBluetoothNotificationTraceJson } from '/host/lib/caps/bluetooth.mjs';
import { $, boot, esc } from '/host/inklab/dom.js';
import { bluetoothController, bluetoothTrace, capsOf } from '/host/inklab/state.js';
import { refreshBluetoothControls, refreshBluetoothTraceState } from '/host/inklab/inspector.js';
import { isStarting, start } from '/host/inklab/lifecycle.js';
import { guard } from '/host/inklab/console-kit.js';

export function wireBluetoothPanel() {
  const bluetoothSelect = $('bluetooth-mode');
  bluetoothSelect.value = bluetoothModeFromSearch(location.search);
  bluetoothSelect.dataset.wired = '1';
  refreshBluetoothControls();
  bluetoothSelect.onchange = async () => {
    const mode = normalizeBluetoothMode(bluetoothSelect.value);
    const url = new URL(location.href);
    url.searchParams.set('bluetooth', mode);
    history.replaceState(null, '', url);
    refreshBluetoothControls();
    // 不在这里 requestDevice：Web Bluetooth 的选择框必须由应用真正的扫描交互触发。
    const inflight = isStarting();
    if (inflight) await inflight;
    await start();
    refreshBluetoothControls();
  };
  $('bluetooth-authorize').onclick = async () => {
    const adapter = bluetoothController.computerBluetooth();
    if (!adapter || typeof adapter.authorizeDevice !== 'function') {
      boot('电脑蓝牙不可用，无法打开设备选择器', 'err');
      return;
    }
    try {
      // authorizeDevice 内部在第一个 await 前同步调用 requestDevice；不要在这里
      // 先做任何异步工作，否则 Chromium 的 transient user activation 会丢失。
      const selected = await adapter.authorizeDevice();
      boot(`电脑蓝牙已选择：${esc(selected && selected.name || '未命名设备')}；原扫描继续`, 'ok');
    } catch (err) {
      boot(`电脑蓝牙选择失败：${esc(err && (err.name || err.message) || err)}`, 'err');
    }
    refreshBluetoothControls();
  };
  $('bluetooth-power').onclick = guard((c) => {
    const available = c.bluetooth.setAvailability(!c.bluetooth.isAvailable());
    return available;
  }, (available) => (available ? '模拟蓝牙适配器已恢复' : '模拟蓝牙适配器已设为不可用；现有连接已断开'));
  $('bluetooth-disconnect').onclick = guard((c) => c.bluetooth.disconnectAll(), '已断开全部模拟 GATT 连接');
  $('bluetooth-notify').onclick = guard((c) => {
    const bytes = parseBluetoothBytes($('bluetooth-bytes').value);
    return c.bluetooth.emitNotification({
      serviceUuid: $('bluetooth-service').value,
      characteristicUuid: $('bluetooth-characteristic').value,
    }, bytes);
  }, (result) => `已发 BLE 通知：${result.bytes.length} bytes · ${result.characteristicUuid}`);
  $('bluetooth-trace-open').onclick = () => $('bluetooth-trace-file').click();
  $('bluetooth-trace-file').onchange = async () => {
    const input = $('bluetooth-trace-file');
    const file = input.files && input.files[0];
    if (!file) return;
    const caps = capsOf();
    if (!caps) { boot('引擎还没跑起来', 'warn'); input.value = ''; return; }
    try {
      if (normalizeBluetoothMode($('bluetooth-mode').value) !== BLUETOOTH_MODES.MOCK) {
        throw new Error('通知 trace 只注入模拟蓝牙；电脑蓝牙保持真实设备数据');
      }
      const trace = parseBluetoothNotificationTraceJson(await file.text(), {
        serviceUuid: $('bluetooth-service').value,
        characteristicUuid: $('bluetooth-characteristic').value,
        intervalMs: 20,
        loop: $('bluetooth-trace-loop').checked,
      });
      if (bluetoothTrace.run && bluetoothTrace.run.stats().running) bluetoothTrace.run.stop();
      const run = caps.bluetooth.playNotificationTrace(trace);
      bluetoothTrace.run = run;
      const started = run.stats();
      boot(`已开始 BLE 通知 trace：${esc(file.name)} · ${started.totalFrames} 帧`
        + `${started.loop ? ' · 循环' : ''}`, 'ok');
      run.done.then(
        (result) => boot(`BLE 通知 trace ${result.stopped ? '已停止' : '已完成'}：`
          + `${run.stats().emittedFrames} 帧`, result.stopped ? 'dim' : 'ok'),
        (err) => boot(`BLE 通知 trace 失败：${esc(err && err.message)}`, 'err'),
      ).then(refreshBluetoothTraceState);
    } catch (err) {
      boot(`BLE 通知 trace：${esc(err && err.message)}`, 'err');
    } finally {
      input.value = '';
      refreshBluetoothTraceState();
    }
  };
  $('bluetooth-trace-stop').onclick = guard((c) => c.bluetooth.stopNotificationTraces(),
    (count) => (count ? `已停止 ${count} 条 BLE 通知 trace` : '没有正在运行的 BLE 通知 trace'));
  $('bluetooth-log').onclick = () => {
    const computer = normalizeBluetoothMode($('bluetooth-mode').value) === BLUETOOTH_MODES.COMPUTER;
    const source = computer ? bluetoothController.computerBluetooth() : capsOf()?.bluetooth;
    const rows = Array.isArray(source && source.calls) ? source.calls.slice(-16) : [];
    boot(rows.length ? `蓝牙调用（最近 ${rows.length} 条）` : '还没有蓝牙调用；先让应用扫描/连接', 'dim');
    for (const row of rows) {
      const { at: _at, operation, ...detail } = row;
      boot(`  ${esc(operation)}${Object.keys(detail).length ? ` ${esc(JSON.stringify(detail))}` : ''}`, 'dim');
    }
  };
}
