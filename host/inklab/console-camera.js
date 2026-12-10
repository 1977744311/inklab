// console-camera.js — 相机面板：模式选择、电脑摄像头授权与权限状态徽标。

import { CAMERA_MODES, cameraModeFromSearch, normalizeCameraMode } from '/host/lib/camera-mode.mjs';
import { requestComputerCameraPermission } from '/host/lib/browser-camera.mjs';
import { $, boot } from '/host/inklab/dom.js';
import { state } from '/host/inklab/state.js';
import { isStarting, start } from '/host/inklab/lifecycle.js';

export function wireCameraPanel() {
  const cameraSelect = $('camera-mode');
  const cameraAuthorize = $('camera-authorize');
  const setCameraBadge = (text, cls = '') => {
    const badge = $('camera-state');
    badge.textContent = text;
    badge.className = `pill ${cls}`;
  };
  const refreshCameraControls = () => {
    const mode = normalizeCameraMode(cameraSelect.value);
    cameraAuthorize.disabled = mode !== CAMERA_MODES.COMPUTER
      || state.cameraPermission === 'requesting';
    if (mode === CAMERA_MODES.MOCK) {
      setCameraBadge('mock', 'ok');
      return;
    }
    const labels = {
      granted: ['ready', 'ok'],
      denied: ['denied', 'err'],
      unavailable: ['unavailable', 'err'],
      requesting: ['requesting…', 'warn'],
      'not-requested': ['待授权', 'warn'],
    };
    const [text, cls] = labels[state.cameraPermission] || labels['not-requested'];
    setCameraBadge(text, cls);
  };
  const authorizeComputerCamera = async () => {
    state.cameraPermission = 'requesting';
    cameraAuthorize.disabled = true;
    refreshCameraControls();
    try {
      await requestComputerCameraPermission();
      state.cameraPermission = 'granted';
      return { ok: true, message: '电脑摄像头权限已取得；未拍照，视频轨道已立即关闭' };
    } catch (err) {
      state.cameraPermission = err?.name === 'NotAllowedError' ? 'denied' : 'unavailable';
      return { ok: false, message: `${err?.name || 'Error'}：${err?.message || String(err)}` };
    } finally {
      refreshCameraControls();
    }
  };
  cameraSelect.value = cameraModeFromSearch(location.search);
  cameraSelect.dataset.wired = '1';
  refreshCameraControls();
  // 直接用 ?camera=computer 打开时不能擅自弹权限；只读已有状态，让按钮给出明确提示。
  if (cameraSelect.value === CAMERA_MODES.COMPUTER && navigator.permissions?.query) {
    navigator.permissions.query({ name: 'camera' }).then((permission) => {
      if (permission.state === 'granted' || permission.state === 'denied') {
        state.cameraPermission = permission.state;
        refreshCameraControls();
      }
    }).catch(() => { /* Permissions API 不支持 camera 时保留“待授权” */ });
  }
  cameraSelect.onchange = async () => {
    const mode = normalizeCameraMode(cameraSelect.value);
    const url = new URL(location.href);
    url.searchParams.set('camera', mode);
    history.replaceState(null, '', url);
    let permissionResult = null;
    if (mode === CAMERA_MODES.COMPUTER) {
      // onchange 本身是真实用户交互，必须在任何异步重载之前发起 getUserMedia。
      permissionResult = await authorizeComputerCamera();
    } else {
      state.cameraPermission = 'not-requested';
      refreshCameraControls();
    }
    // 能力表只在 InkView 启动时注入，切换来源必须重建实例。若正赶上冷启动，
    // 先让它收尾再重建，避免 start() 的防重入把这次切换悄悄吞掉。
    const inflight = isStarting();
    if (inflight) await inflight;
    await start();
    if (permissionResult) {
      boot(permissionResult.ok ? permissionResult.message : `电脑摄像头授权失败：${permissionResult.message}`,
        permissionResult.ok ? 'ok' : 'err');
    }
  };
  cameraAuthorize.onclick = async () => {
    const result = await authorizeComputerCamera();
    boot(result.ok ? result.message : `电脑摄像头授权失败：${result.message}`,
      result.ok ? 'ok' : 'err');
  };
}
