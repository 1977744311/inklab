// device-scenarios.mjs — 工程里能在真机上跑的场景：e2e/device-scenarios/*.json（专门写的）与 e2e/scenarios/*.mjs（模拟器场景，
// 调用 build() 取步骤），以及跑完后把真机截图和模拟器截图并排的对照页。

import { existsSync, realpathSync } from 'node:fs';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const hookedRoots = new Set();
/** 让 Node 认得场景里的 /app/… 引入（每个应用目录注册一次）。 */
async function mapAppImports(appDir) {
  // 用真实路径：模块的 parentURL 是解析过软链的（macOS 的临时目录在 /private 下）。
  const root = pathToFileURL(`${realpathSync(resolve(appDir))}/`).href;
  if (hookedRoots.has(root)) return;
  hookedRoots.add(root);
  const { register } = await import('node:module');
  register(new URL('./scenario-hooks.mjs', import.meta.url), { data: { roots: [root] } });
}

/**
 * 模拟器的 .mjs 场景也拿来在真机上跑：调用 build() 拿到步骤，原样交给真机驱动。
 * 能在真机上做的只有按键（方向键按触控板手势做）、等待、截图、长按唤醒；
 * 用到 do / expect 函数、模拟硬件的场景会被标成不支持并说明原因，不会去猜它想观测什么。
 */
export async function loadSimulatorScenarios(appDir, { timeoutMs = 3000 } = {}) {
  const directory = join(appDir, 'e2e/scenarios');
  let files;
  try { files = (await readdir(directory)).filter((f) => /^[\w.-]+\.mjs$/.test(f)).sort(); } catch { return []; }
  const out = [];
  if (files.length) await mapAppImports(appDir);
  for (const file of files) {
    const path = join(directory, file);
    try {
      const { mtimeMs } = await stat(path);
      const mod = await import(`${pathToFileURL(path).href}?t=${Math.round(mtimeMs)}`);
      const scene = mod.default || {};
      if (!scene.id || !/^[\w.-]+$/.test(String(scene.id))) throw new Error('缺少合法的 id');
      const built = typeof scene.build === 'function'
        ? await Promise.race([Promise.resolve().then(() => scene.build()), new Promise((_, reject) => setTimeout(() => reject(new Error('build() 超时')), timeoutMs))])
        : scene.steps;
      if (!Array.isArray(built)) throw new Error('build() 没有返回步骤数组');
      const steps = built.map((step) => (step && typeof step.shot === 'object' && step.shot && typeof step.shot.name === 'string'
        ? { ...step, shot: step.shot.name } : step));
      out.push({ id: String(scene.id), title: scene.title || scene.id, summary: scene.summary,
        source: 'project-simulator', file: `e2e/scenarios/${file}`, device: { readOnly: false, steps } });
    } catch (err) {
      const needsContext = /destructure|undefined/.test(err.message);
      out.push({ id: `invalid-${file}`, title: file, source: 'project-simulator',
        error: needsContext ? `build() 需要模拟器提供的上下文（${err.message}），不能直接在真机上跑`
          : `模拟器场景装载失败（${err.message}）；在真机上跑需要能在 Node 里直接调用 build()` });
    }
  }
  return out;
}

export async function loadDeviceScenarios(appDir) {
  const directory = join(appDir, 'e2e/device-scenarios');
  const scenarios = [];
  let files;
  try { files = await readdir(directory); } catch { return mergeSimulator(scenarios, appDir); }
  for (const file of files.filter((f) => /^[a-zA-Z0-9._-]+\.json$/.test(f)).sort()) {
    try {
      const body = await readFile(join(directory, file), 'utf8');
      if (body.length > 256 * 1024) throw new Error('场景文件超过 256 KiB');
      const scene = JSON.parse(body);
      if (!scene.id || typeof scene.id !== 'string' || !/^[\w.-]+$/.test(scene.id)) throw new Error('id 必须由字母、数字、点、下划线或连字符组成');
      if (scenarios.some((s) => s.id === scene.id)) throw new Error('重复场景 id');
      scenarios.push({ ...scene, source: 'project-device', file: `e2e/device-scenarios/${file}` });
    } catch (err) { scenarios.push({ id: `invalid-${file}`, title: file, source: 'project-device', error: err.message }); }
  }
  return mergeSimulator(scenarios, appDir);
}

/** 专门写的真机场景优先：同 id 的模拟器场景不再列出。 */
async function mergeSimulator(scenarios, appDir) {
  const taken = new Set(scenarios.map((s) => s.id));
  return [...scenarios, ...(await loadSimulatorScenarios(appDir)).filter((s) => !taken.has(s.id))];
}

/**
 * 同名截图配对成「模拟器 vs 真机」对照页（图片内嵌，单文件可直接打开）。
 * 模拟器那边先找截图基线（e2e/baselines/<场景>/<名>.png），没有再找最近一次报告（e2e/report/<场景>/<名>.png）。
 */
export async function writeCompareReport({ appDir, scenarioId, title, shots, directory }) {
  const latest = new Map();
  for (const shot of shots) latest.set(shot.name, shot);
  const rows = [];
  for (const [name, shot] of latest) {
    let simulator = null;
    for (const candidate of [join(appDir, 'e2e/baselines', scenarioId, `${name}.png`), join(appDir, 'e2e/report', scenarioId, `${name}.png`)]) {
      if (existsSync(candidate)) { simulator = candidate; break; }
    }
    rows.push({ name, simulator, device: shot.file });
  }
  const img = async (path) => (path ? `<img src="data:image/png;base64,${(await readFile(path)).toString('base64')}" alt="">` : '<p class="missing">模拟器没有这张图（先在模拟器跑一次场景，或接受基线）</p>');
  const esc = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const body = [];
  for (const row of rows) body.push(`<tr><th>${esc(row.name)}</th><td>${await img(row.simulator)}</td><td>${await img(row.device)}</td></tr>`);
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(title || scenarioId)} · 模拟器 vs 真机</title>
<style>body{font:14px system-ui;margin:16px;background:#111;color:#ddd}table{border-collapse:collapse}th,td{border:1px solid #333;padding:8px;vertical-align:top}
th{text-align:left;white-space:nowrap}img{max-width:360px;display:block}.missing{color:#a87;max-width:240px}</style></head>
<body><h1>${esc(title || scenarioId)}</h1><p>同名截图并排：左边模拟器（基线或最近一次报告），右边真机原图。真机上方向键按触控板手势执行（前滑同时发右和下）。</p>
<table><thead><tr><th>截图</th><th>模拟器</th><th>真机</th></tr></thead><tbody>${body.join('')}</tbody></table></body></html>`;
  const file = join(directory, 'compare.html');
  await writeFile(file, html);
  return { file, pairs: rows.filter((r) => r.simulator).length, missing: rows.filter((r) => !r.simulator).map((r) => r.name) };
}
