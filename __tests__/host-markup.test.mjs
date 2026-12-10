// host-markup.test.mjs — 页面里手写的下拉选项必须与代码里的权威列表一一对应。
// 候选项（连同中文标签）写在 HTML 里，取值却由代码解释：两边一旦漂移，
// 选中的值会被静默回落成默认值，或者新模式在界面上根本选不到。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { LIGHTING_PROFILES, PREVIEW_MODES } from '../lib/lighting.mjs';
import { CAMERA_MODES } from '../lib/camera-mode.mjs';
import { BLUETOOTH_MODES } from '../lib/bluetooth-mode.mjs';
import { SENSOR_NAMES } from '../lib/caps/contract.mjs';
import { IMU_MODES } from '../lib/node/imu-build.mjs';

const read = (file) => readFile(new URL(`../host/${file}`, import.meta.url), 'utf8');

function optionValues(html, id) {
  const select = new RegExp(`<select id="${id}"[^>]*>([\\s\\S]*?)</select>`).exec(html);
  assert.ok(select, `页面里找不到 <select id="${id}">`);
  return [...select[1].matchAll(/<option value="([^"]*)"/g)].map((match) => match[1]);
}

const SELECTS = [
  ['index.html', 'preview-mode', PREVIEW_MODES.map((mode) => mode.id)],
  ['index.html', 'lighting-profile', LIGHTING_PROFILES.map((profile) => profile.id)],
  ['index.html', 'camera-mode', Object.values(CAMERA_MODES)],
  ['index.html', 'bluetooth-mode', Object.values(BLUETOOTH_MODES)],
  ['device.html', 'imu-mode', IMU_MODES],
];

for (const [file, id, expected] of SELECTS) {
  test(`${file} 的 #${id} 选项与权威列表一致`, async () => {
    assert.deepEqual(optionValues(await read(file), id), [...expected]);
  });
}

// 传感器下拉：每个页面自己排顺序，只要求不多不少。
for (const [file, id] of [['index.html', 'sensor-pick'], ['device.html', 'imu-fault-sensor']]) {
  test(`${file} 的 #${id} 列出全部传感器名，一个不多一个不少`, async () => {
    assert.deepEqual(optionValues(await read(file), id).sort(), [...SENSOR_NAMES].sort());
  });
}
