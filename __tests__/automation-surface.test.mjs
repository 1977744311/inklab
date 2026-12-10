// `window.__inklab` 自动化面的契约。
//
// 它的成员散落在三处字面量里，没有任何一处声明「这是对外承诺」：
//   · host/inklab/state.js 的 `const state = {…}`——单玩家页上 window.__inklab 就是它；
//   · host/inklab.js 的 `Object.assign(state, {…})`——方法部分；
//   · host/players.js 的 `const facade = {…}`——多玩家页上的外壳，其余成员落到主玩家的 state 上。
// 改名或删掉一个成员，宿主自己照常启动，直到某个场景脚本、e2e 驱动或读文档的人才发现它没了。
// 这里把三处合起来读成「宿主定义了哪些成员」，再对账：下游登记的、仓库文本里写到的 `__inklab.<成员>`
// （文档、宿主注释、e2e 驱动、示例工程的场景脚本）都得存在。
//
// 检查的边界：只看 `__inklab.` 后面紧跟的第一段名字。`__inklab['x']`、先取别名（`const lab = __inklab`）
// 再 `lab.foo()`、`__inklab.caps.xxx` 的第二段，都不在检查范围；`__tests__/` 里常有合成数据，故意不扫。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { objectLiteralKeys } from './support/module-graph.mjs';
import { AUTOMATION_SURFACE } from './support/architecture-rules.mjs';
import { ROOT, isLocalState, listFiles } from './support/sources.mjs';

const read = (path) => readFile(join(ROOT, path), 'utf8');

const variableLiteral = (name) => (node) => (
  node.type === 'VariableDeclarator' && node.id.name === name && node.init?.type === 'ObjectExpression' ? node.init : null);
const objectAssignLiteral = (target) => (node) => (
  node.type === 'CallExpression'
  && node.callee.type === 'MemberExpression' && node.callee.object.name === 'Object' && node.callee.property.name === 'assign'
  && node.arguments[0]?.name === target && node.arguments[1]?.type === 'ObjectExpression' ? node.arguments[1] : null);

const stateKeys = objectLiteralKeys(await read('host/inklab/state.js'), variableLiteral('state'));
const methodKeys = objectLiteralKeys(await read('host/inklab.js'), objectAssignLiteral('state'));
const facadeKeys = objectLiteralKeys(await read('host/players.js'), variableLiteral('facade'));
// 单玩家页的成员；多玩家页在它之上多出 facade 独有的几个（其余经 Proxy 落到主玩家的 state）。
const singlePage = new Set([...stateKeys ?? [], ...methodKeys ?? []]);
const facadeOnly = (facadeKeys ?? []).filter((name) => !singlePage.has(name)).sort();
const defined = new Set([...singlePage, ...facadeOnly]);

/** 仓库里写到的 `__inklab.<成员>`：名字 → 出现在哪些文件。文档与注释里的写法同样算数——那就是对外的说明。 */
async function referencedMembers() {
  const skip = (path) => isLocalState(path) || path === join(ROOT, '__tests__');
  const sources = (await listFiles(ROOT, skip)).filter((path) => /\.(mjs|js|html)$/.test(path));
  const docs = (await readdir(join(ROOT, 'docs'))).filter((name) => name.endsWith('.md')).map((name) => join(ROOT, 'docs', name));
  const found = new Map();
  for (const path of [...sources, ...docs, join(ROOT, 'README.md'), join(ROOT, 'README.zh-CN.md')]) {
    for (const [, name] of (await readFile(path, 'utf8')).matchAll(/\b__inklab\??\.(\w+)/g)) {
      const file = path.slice(ROOT.length);
      if (!found.has(name)) found.set(name, new Set());
      found.get(name).add(file);
    }
  }
  return found;
}

test('成员读取没有失效：三处字面量都找得到，而且不是空的', () => {
  assert.ok(stateKeys, 'host/inklab/state.js 里找不到 const state = {…}');
  assert.ok(methodKeys, 'host/inklab.js 里找不到 Object.assign(state, {…})');
  assert.ok(facadeKeys, 'host/players.js 里找不到 const facade = {…}');
  assert.ok(stateKeys.length > 10 && methodKeys.length > 10 && facadeKeys.length > 5);
});

test('登记的自动化面成员（下游在用）单玩家页上就有：它们不能只靠多玩家页的 facade 撑着', () => {
  assert.deepEqual(AUTOMATION_SURFACE.names.filter((name) => !singlePage.has(name)), []);
});

test('只有多玩家页才有的成员就这几个：单玩家页上的成员别悄悄退化成只在 facade 里有', () => {
  assert.deepEqual(facadeOnly, ['activePlayer', 'clearAllCaches', 'selectPlayer']);
});

test('文档、宿主注释、e2e 驱动与场景脚本写到的 __inklab.<成员> 都定义在宿主里', async () => {
  const missing = [...await referencedMembers()]
    .filter(([name]) => !defined.has(name))
    .map(([name, files]) => `${name}（${[...files].join('、')}）`);
  assert.deepEqual(missing, []);
});
