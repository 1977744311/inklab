import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import {
  THEME_STORAGE_KEY, normalizeUiTheme, nextUiTheme, normalizeControlGroup, storedBoolean, initialInspectorCollapsed,
} from '../lib/ui-preferences.mjs';
import { ROOT, listFiles, stripComments } from './support/sources.mjs';

test('主题只有浅色/暗色，非法值回到安全默认', () => {
  assert.equal(normalizeUiTheme('light'), 'light');
  assert.equal(normalizeUiTheme('unknown'), 'dark');
  assert.equal(nextUiTheme('dark'), 'light');
  assert.equal(nextUiTheme('light'), 'dark');
});

test('能力分组默认是交互，不会恢复一个已删除的页签', () => {
  assert.equal(normalizeControlGroup('devices'), 'devices');
  assert.equal(normalizeControlGroup('old-tab'), 'interaction');
});

test('Inspector 在窄屏默认收起，但用户显式选择永远优先', () => {
  assert.equal(initialInspectorCollapsed(1260), true);
  assert.equal(initialInspectorCollapsed(1261), false);
  assert.equal(initialInspectorCollapsed(900, '0'), false);
  assert.equal(initialInspectorCollapsed(1800, '1'), true);
  assert.equal(storedBoolean('true'), true);
  assert.equal(storedBoolean('false', true), false);
});

test('主题存储键只在 ui-preferences.mjs 定义一次；首帧脚本是唯一例外（经典脚本不能 import），在这里对账', async () => {
  assert.equal(THEME_STORAGE_KEY, 'inklab.theme', '键值是用户已存偏好的兼容面：改了就让所有人的主题选择失效');
  const literal = /['"`]inklab\.theme['"`]/;
  const holders = [];
  for (const dir of ['host', 'lib', 'scenarios']) {
    for (const path of await listFiles(join(ROOT, dir))) {
      if (!/\.(mjs|js|html)$/.test(path)) continue;
      if (literal.test(stripComments(await readFile(path, 'utf8')))) holders.push(relative(ROOT, path));
    }
  }
  assert.deepEqual(holders.sort(), ['host/theme-init.js', 'lib/ui-preferences.mjs'],
    '其余页面脚本都该引用 THEME_STORAGE_KEY，不要再写一份字面量');
  const init = await readFile(join(ROOT, 'host', 'theme-init.js'), 'utf8');
  assert.ok(init.includes(`localStorage.getItem('${THEME_STORAGE_KEY}')`), '首帧脚本读的必须是同一个键');
});

test('模拟器页只有主题写在原始存储里：应用存储是隔离过的，首帧脚本读不到那里；其余偏好仍随应用存储', async () => {
  const prefs = stripComments(await readFile(join(ROOT, 'host', 'inklab', 'prefs.js'), 'utf8'));
  assert.match(prefs, /UI_PREF_KEYS\.theme\s*\?\s*state\.playerStorage\.hostLocalStorage\s*:\s*localStorage\b/,
    'prefs.js 必须只把主题键路由到 state.playerStorage.hostLocalStorage、其余走 localStorage：'
    + '主题写进隔离存储，刷新后首帧脚本读不到；其余偏好改放哪里是待确认 Q-009，不要顺手改');
});
