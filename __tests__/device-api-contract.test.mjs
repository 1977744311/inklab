// 真机页面（host/device.js、host/device-mirror.js）与服务端路由表（lib/node/device-http.mjs）之间的接口契约。
// 路由名与令牌头是两端各写一遍的字符串：页面拼错、或服务端改了名，不会有任何报错，只是某个按钮在真机上点了回 404 / 405 / 403，
// 而主页面脚本没有别的测试会去加载它。这里用 AST 抽出页面里字面量写出的调用与服务端认得的路由，要求调用都对得上（含方法），
// 页面发的 x-inklab-* 头服务端都读。抽取器的盲区见 deviceCallRoutes 的注释；服务端有、页面不调的路由不在这里管。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { deviceCallRoutes, deviceHandledRoutes, stringLiterals } from './support/module-graph.mjs';

const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), 'utf8');
const PAGES = ['host/device.js', 'host/device-mirror.js'];
const SERVER = 'lib/node/device-http.mjs';

/** 服务端怎么认这次调用：返回认得它的路由登记的方法（空 = 没人认）。 */
function methodsServing(call, { exact, prefixes }) {
  const methods = new Set();
  for (const [route, set] of exact) {
    if (call.open ? route.startsWith(call.route) : route === call.route) set.forEach((method) => methods.add(method));
  }
  for (const [prefix, set] of prefixes) {
    if (call.route.startsWith(prefix) || (call.open && prefix.startsWith(call.route))) set.forEach((method) => methods.add(method));
  }
  return methods;
}

test('页面调用的每条真机路由，服务端都认得，方法也一致', async () => {
  const handled = deviceHandledRoutes(await read(SERVER));
  const problems = [];
  let seen = 0;
  for (const file of PAGES) {
    for (const call of deviceCallRoutes(await read(file))) {
      seen += 1;
      const methods = methodsServing(call, handled);
      const label = `${file}：${call.method ?? '?'} ${call.route}${call.open ? '…' : ''}`;
      if (!methods.size) problems.push(`${label} 服务端没有这条路由`);
      else if (call.method && !methods.has(call.method)) problems.push(`${label} 服务端只认 ${[...methods].join('/')}`);
    }
  }
  assert.ok(seen >= 20 && handled.exact.size >= 15 && handled.prefixes.size >= 3,
    `抽取器失明了？页面调用 ${seen} 次，服务端精确路由 ${handled.exact.size} 条、前缀 ${handled.prefixes.size} 条`);
  assert.deepEqual(problems, []);
});

test('页面发出的 x-inklab-* 请求头，服务端都读', async () => {
  const ours = (values) => [...values].filter((value) => /^x-inklab-/i.test(value)).map((value) => value.toLowerCase());
  const served = new Set(ours(stringLiterals(await read(SERVER))));
  const sent = new Map();
  for (const file of PAGES) for (const name of ours(stringLiterals(await read(file)))) sent.set(name, file);
  assert.ok(served.size > 0 && sent.size > 0, `抽取器失明了？服务端读 ${served.size} 个头、页面发 ${sent.size} 个`);
  assert.deepEqual([...sent].filter(([name]) => !served.has(name)).map(([name, file]) => `${file}：${name}`), []);
});
