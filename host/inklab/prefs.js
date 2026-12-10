// prefs.js — 界面偏好：主题 / 控制台分组 / 说明开关 / Inspector 折叠，及其 localStorage 持久化。

import { THEME_STORAGE_KEY, nextUiTheme, normalizeControlGroup, normalizeUiTheme } from '/host/lib/ui-preferences.mjs';
import { $ } from '/host/inklab/dom.js';
import { state } from '/host/inklab/state.js';

export const UI_PREF_KEYS = Object.freeze({
  theme: THEME_STORAGE_KEY,
  controls: 'inklab.controls',
  hints: 'inklab.hints',
  inspector: 'inklab.inspectorCollapsed',
});
// 主题要在首帧脚本（theme-init.js）里读到，那时还不知道应用存储的命名空间，所以只能放在没被隔离的原始存储里；
// 其余偏好仍写进被隔离的存储（跟着应用与座位走，是否迁出见 backlog Q-009）。
const storageFor = (key) => (key === UI_PREF_KEYS.theme ? state.playerStorage.hostLocalStorage : localStorage);
export const readUiPref = (key) => {
  try { return storageFor(key).getItem(key); } catch { return null; }
};
const writeUiPref = (key, value) => {
  try { storageFor(key).setItem(key, String(value)); } catch { /* 禁用存储时本轮仍可用 */ }
};

export function applyUiTheme(value, { persist = true } = {}) {
  const theme = normalizeUiTheme(value, state.theme);
  state.theme = theme;
  document.documentElement.dataset.theme = theme;
  const next = nextUiTheme(theme);
  const button = $('theme-toggle');
  if (button) {
    button.innerHTML = `<i class="ico ${next === 'light' ? 'i-sun' : 'i-moon'}"></i>`;
    button.title = `切换到${next === 'light' ? '浅色' : '暗色'}界面`;
    button.setAttribute('aria-label', button.title);
  }
  if (persist) writeUiPref(UI_PREF_KEYS.theme, theme);
  return theme;
}

export function applyControlGroup(value, { persist = true } = {}) {
  const group = normalizeControlGroup(value);
  state.controlGroup = group;
  const grid = $('control-grid');
  if (grid) {
    grid.dataset.group = group;
    grid.scrollTop = 0;
  }
  for (const tab of document.querySelectorAll('[data-control-target]')) {
    const selected = tab.dataset.controlTarget === group;
    tab.classList.toggle('on', selected);
    tab.setAttribute('aria-selected', String(selected));
  }
  if (persist) writeUiPref(UI_PREF_KEYS.controls, group);
  return group;
}

export function applyHintsVisibility(value, { persist = true } = {}) {
  const visible = Boolean(value);
  state.hintsVisible = visible;
  document.body.classList.toggle('show-hints', visible);
  const button = $('hints-toggle');
  if (button) {
    button.classList.toggle('on', visible);
    button.setAttribute('aria-pressed', String(visible));
    button.textContent = visible ? '收起说明' : '说明';
  }
  if (persist) writeUiPref(UI_PREF_KEYS.hints, visible ? '1' : '0');
  return visible;
}

export function applyInspectorCollapsed(value, { persist = true } = {}) {
  const collapsed = Boolean(value);
  state.inspectorCollapsed = collapsed;
  document.body.classList.toggle('inspector-collapsed', collapsed);
  const button = $('inspector-toggle');
  if (button) {
    button.classList.toggle('on', !collapsed);
    button.setAttribute('aria-expanded', String(!collapsed));
    button.innerHTML = '<i class="ico i-panel"></i>';
    button.title = collapsed ? '展开 Inspector' : '收起 Inspector';
    button.setAttribute('aria-label', button.title);
  }
  if (persist) writeUiPref(UI_PREF_KEYS.inspector, collapsed ? '1' : '0');
  return collapsed;
}
