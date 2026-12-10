// 模块图扫描器本身的单测：架构规则的可信度取决于它读 import / export 的准确度。
import test from 'node:test';
import assert from 'node:assert/strict';

import { join } from 'node:path';

import {
  parseModule, resolveSpecifier, findCycles, reachableFrom, areaOf, objectLiteralKeys, searchParamNames,
  deviceCallRoutes, deviceHandledRoutes, stringLiterals,
} from './support/module-graph.mjs';
import { ROOT, isLocalState } from './support/sources.mjs';

const parse = (source, file = 'lib/x.mjs') => parseModule(file, source);

test('说明符解析：相对路径、浏览器绝对 URL 映射到仓库目录，外部模块为 null', () => {
  assert.equal(resolveSpecifier('lib/node/a.mjs', '../driver.mjs'), 'lib/driver.mjs');
  assert.equal(resolveSpecifier('lib/a.mjs', './caps/llm.mjs'), 'lib/caps/llm.mjs');
  assert.equal(resolveSpecifier('host/inklab/a.js', '/host/lib/shots.mjs'), 'lib/shots.mjs');
  assert.equal(resolveSpecifier('host/inklab/a.js', '/host/inklab/state.js'), 'host/inklab/state.js');
  assert.equal(resolveSpecifier('host/inklab/a.js', '/scenarios/index.mjs'), 'scenarios/index.mjs');
  for (const spec of ['node:fs', '/app/e2e/x.mjs', '/runtimes/a/ink-glue.js', 'eslint']) {
    assert.equal(resolveSpecifier('lib/a.mjs', spec), null, spec);
  }
});

test('本机状态与跑测产物不算仓库内容：跑过 e2e 的机器与干净 clone 扫出同样的文件', () => {
  for (const rel of [
    'node_modules/espree/package.json', '.git/HEAD', '.engine/runtimes/a/engine.wasm', '.runs/matrix/last.json',
    'fixtures/cap-probe-app/e2e/report/smoke/smoke.mp4', 'e2e/report/last-run.json',
  ]) assert.equal(isLocalState(join(ROOT, rel)), true, rel);
  for (const rel of [
    'lib/shots.mjs', 'fixtures/cap-probe-app/e2e/smoke.mjs', 'docs/architecture/map.md', 'lib/node/report.mjs',
    'fixtures/cap-probe-app/e2e/reporter.mjs',
  ]) assert.equal(isLocalState(join(ROOT, rel)), false, rel);
});

test('import：具名（含别名与多行）、默认、命名空间、裸 import', () => {
  const m = parse(`
    import def from './a.mjs';
    import { one, two as deux } from './b.mjs';
    import {
      multi,
      line,
    } from './c.mjs';
    import * as ns from './d.mjs';
    import dflt, { extra } from './e.mjs';
    import './side-effect.mjs';
  `);
  const names = Object.fromEntries(m.imports.map((i) => [i.spec, i.names]));
  assert.deepEqual(names, {
    './a.mjs': ['default'], './b.mjs': ['one', 'two'], './c.mjs': ['multi', 'line'],
    './d.mjs': '*', './e.mjs': ['default', 'extra'], './side-effect.mjs': [],
  });
});

test('字符串、模板、注释里长得像 import 的文本不算依赖', () => {
  const m = parse([
    "const a = \"import { x } from './fake-string.mjs'\";",
    'const b = `',
    "import y from './fake-template.mjs';",
    '`;',
    "// import z from './fake-comment.mjs';",
    "/* import w from './fake-block.mjs'; */",
    "import real from './real.mjs';",
  ].join('\n'));
  assert.deepEqual(m.imports.map((i) => i.spec), ['./real.mjs']);
});

test('import()：能确定取走的名字就记名字，否则是整个命名空间；带 ${} 的路径不算', () => {
  const m = parse(`
    const { a, b: renamed } = await import('./destructured.mjs');
    const one = (await import('./member.mjs')).picked;
    const whole = await import('./whole.mjs');
    await import('./bare.mjs');
    await import(\`./\${dynamic}.mjs\`);
    await import(computed);
  `);
  const names = Object.fromEntries(m.imports.map((i) => [i.spec, i.names]));
  assert.deepEqual(names, {
    './destructured.mjs': ['a', 'b'], './member.mjs': ['picked'], './whole.mjs': '*', './bare.mjs': '*',
  });
  assert.ok(m.imports.every((i) => i.kind === 'dynamic'));
});

test('export：声明、解构、清单（含别名与 default）、re-export、export *', () => {
  const m = parse(`
    export function fn() {}
    export async function afn() {}
    export class Klass {}
    export const A = 1, B = 2;
    export const { c, d: renamedD } = obj;
    export let [e] = arr;
    const hidden = 1, shown = 2;
    export { shown, hidden as exposed, shown as default };
    export { fromElsewhere, other as another } from './re.mjs';
    export * from './all.mjs';
    export * as space from './ns.mjs';
  `);
  assert.deepEqual([...m.exports].sort(), [
    'A', 'B', 'Klass', 'afn', 'another', 'c', 'default', 'e', 'exposed', 'fn', 'fromElsewhere', 'renamedD', 'shown', 'space',
  ]);
  assert.deepEqual(m.reexportAll, ['lib/all.mjs']);
  const re = m.imports.filter((i) => i.kind === 'reexport').map((i) => [i.spec, i.names]);
  assert.deepEqual(re, [['./re.mjs', ['fromElsewhere', 'other']], ['./all.mjs', '*'], ['./ns.mjs', '*']]);
});

test('export default 声明', () => {
  assert.deepEqual(parse('export default function () {}').exports, ['default']);
  assert.deepEqual(parse('export default { a: 1 };').exports, ['default']);
});

test('references：不数声明、导出清单、属性名；数调用；不数函数体内的自我递归', () => {
  const m = parse(`
    export function used() {}
    export function unused() {}
    export function recursive(n) { return n ? recursive(n - 1) : 0; }
    export const CONST = 1;
    function helper() { return used(); }
    const obj = { unused: 1, helper };
    obj.unused;
    export { helper as aliased };
    const shorthand = { CONST };
  `);
  assert.equal(m.references('used'), 1, 'helper 里调用了 used');
  assert.equal(m.references('unused'), 0, '同名属性与成员访问不是对导出函数的引用');
  assert.equal(m.references('recursive'), 0, '只有自我递归 = 没人用');
  assert.equal(m.references('CONST'), 1, '简写属性 { CONST } 是一次引用');
  assert.equal(m.references('helper'), 1, '对象简写里引用了 helper；导出清单不算');
});

test('经典脚本（非模块）也能解析', () => {
  const m = parse('(function () { var x = 1; with (window) { x = 2; } })();', 'lib/device-imu/shim.js');
  assert.equal(m.sourceType, 'script');
});

test('环检测：自环、二元环、长环；无环图为空', () => {
  const graph = (edges) => new Map(Object.entries(edges).map(([file, deps]) => [file, {
    imports: deps.map((target) => ({ target })), reexportAll: [],
  }]));
  assert.deepEqual(findCycles(graph({ a: ['b'], b: ['c'], c: [] })), []);
  assert.deepEqual(findCycles(graph({ a: ['a'] })), [['a']]);
  assert.deepEqual(findCycles(graph({ a: ['b'], b: ['a'], c: ['a'] })), [['a', 'b']]);
  assert.deepEqual(findCycles(graph({ a: ['b'], b: ['c'], c: ['a'], d: [] })), [['a', 'b', 'c']]);
});

test('可达性：沿任意依赖边，入口自己也算', () => {
  const modules = new Map(Object.entries({ entry: ['a'], a: ['b'], b: [], orphan: ['a'] })
    .map(([file, deps]) => [file, { imports: deps.map((target) => ({ target })), reexportAll: [] }]));
  assert.deepEqual([...reachableFrom(modules, ['entry'])].sort(), ['a', 'b', 'entry']);
});

test('对象字面量的键：含 getter、方法、简写与字符串键；没找到为 null；展开与计算键读不出完整键集，直接报错', () => {
  const variable = (name) => (node) => (node.type === 'VariableDeclarator' && node.id.name === name ? node.init : null);
  const source = "const a = { x: 1, y() {}, get z() { return 1; }, w, 'q-r': 2 }; const b = { ...a }; const c = { [w]: 1 };";
  assert.deepEqual(objectLiteralKeys(source, variable('a')), ['x', 'y', 'z', 'w', 'q-r']);
  assert.equal(objectLiteralKeys(source, variable('missing')), null);
  assert.throws(() => objectLiteralKeys(source, variable('b')), /展开或计算键/);
  assert.throws(() => objectLiteralKeys(source, variable('c')), /展开或计算键/);
});

test('URL 参数名：URLSearchParams 实例（new、.searchParams、绑定了它们的变量）上字面量实参的读写；别的 get/set 与非字面量实参不算', () => {
  const source = `
    const q = new URLSearchParams(location.search);
    const { searchParams } = new URL(location.href);
    searchParams.get('eta');
    const { searchParams: renamed } = window.location;
    renamed.has('theta');
    let later;
    later = new URLSearchParams();
    later.set('iota', '1');
    const alias = q;
    alias.get(\`kappa\`);
    let lazy;
    lazy ??= new URLSearchParams();
    lazy.get('xi');
    const { searchParams: withDefault = new URLSearchParams() } = options;
    withDefault.get('omicron');
    const { [searchParams]: computed } = options;
    computed.get('not-an-instance');
    q.get(\`\${prefix}-lambda\`);
    const other = new Map();
    const a = q.get('alpha') || other.get('map-key');
    const b = new URLSearchParams(x).has('beta');
    const url = new URL(base);
    url.searchParams.set('gamma', '1');
    url.searchParams.delete('delta');
    for (const name of names) q.has(name);
    q.getAll('epsilon'); q.append('zeta', '1'); q.toString();
    headers.get('content-type');
    function f(params) { return params.get('not-bound'); }
  `;
  assert.deepEqual(searchParamNames(source), ['alpha', 'beta', 'delta', 'epsilon', 'eta', 'gamma', 'iota', 'kappa', 'omicron', 'theta', 'xi', 'zeta']);
  assert.deepEqual(searchParamNames('const s = 1;'), []);
});

test('真机接口调用：api() / pushAction() 的字面量、三元分支、模板前缀，以及 /api/device/ 开头的字符串；别的调用、非字面量路由、空路由不算', () => {
  const source = `
    api('status');
    api('imu/mode', { mode: 1 });
    api(owned ? 'release' : 'acquire', {});
    api(\`run/\${id}\`);
    api(route, body);
    pushAction('push', {});
    pushAction('exit');
    other('status');
    fetchFn('/api/device/recording', { method: 'POST' });
    new EventSource(\`/api/device/mirror/events/\${id}\`);
    const fixed = \`/api/device/artifact/x\`;
    async function api(path) { return fetch(\`/api/device/\${path}\`); }
    const prefix = '/api/device/';
  `;
  const shape = (calls) => calls.map(({ method, route, open }) => `${method ?? '-'} ${route}${open ? '…' : ''}`);
  assert.deepEqual(shape(deviceCallRoutes(source)), [
    'GET status', 'POST imu/mode', 'POST release', 'POST acquire', 'GET run/…', 'POST push', 'POST exit',
    '- recording', '- mirror/events/…', '- artifact/x',
  ]);
  assert.deepEqual(deviceCallRoutes('const s = 1;'), []);
});

test('真机路由表：route === 与 startsWith 的字面量；和 req.method === GET 同在一个 && 里的是 GET，其余是 POST；被 ! 否定的 startsWith 与别的变量不算', () => {
  const source = `
    function handle(req, res, url) {
      if (req.method === 'GET' && route === 'status') {}
      if (req.method === 'GET' && route.startsWith('logs/events/')) {}
      if (token !== service.token && !route.startsWith('artifact/') && !route.startsWith('mirror/events/')) {}
      if (req.method === 'GET' && route.startsWith('artifact/')) {}
      if (req.method !== 'POST') {}
      if (route === 'recording') {}
      if (route === 'enable') x = 1;
      else if (route === 'imu/mark') x = 2;
      if (other === 'ignored' || name.startsWith('also-ignored')) {}
      if (req.method === 'POST' && url.pathname === '/api/device/by-path') {}
      if (url.pathname === '/elsewhere') {}
    }`;
  const { exact, prefixes } = deviceHandledRoutes(source);
  const shape = (table) => [...table].map(([route, methods]) => `${[...methods].join('/')} ${route}`);
  assert.deepEqual(shape(exact), ['GET status', 'POST recording', 'POST enable', 'POST imu/mark', 'POST by-path']);
  assert.deepEqual(shape(prefixes), ['GET logs/events/', 'GET artifact/']);
});

test('字符串字面量：去重收集，不含模板与标识符', () => {
  assert.deepEqual([...stringLiterals("const a = 'x-one'; f('x-two', \"x-one\"); const t = `x-three`; g(x4, 4, null, /re/);")].sort(), ['x-one', 'x-two']);
});

test('按 id 取元素：$、getElementById 与各种选择器取法的字面量；接收者不是裸 document 算 foreign；动态实参、属性选择器里的 #、别的方法不算', () => {
  const m = parse([
    "$('a'); $(`b`); $(dynamic); $(`c${x}`); $(); $(5); other.$('not-ours');",
    "document.getElementById('d'); document.getElementById(variable); document['getElementById']('computed'); document[getElementById]('weird');",
    "p.window.document.getElementById('e'); frame.contentDocument.getElementById('f');",
    "document.querySelector('#g .k'); document.querySelectorAll('.k, #h, #i-j');",
    "document.querySelector('[data-x=\"#attr\"] > #real'); el.querySelector('#k'); el?.closest('#l'); event.target.matches('#m');",
    "document.querySelector('.only-class'); document.title; obj.get('#nope');",
  ].join('\n'));
  assert.deepEqual(m.elementIds, [
    { id: 'a', foreign: false }, { id: 'b', foreign: false },
    { id: 'd', foreign: false },
    { id: 'e', foreign: true }, { id: 'f', foreign: true },
    { id: 'g', foreign: false }, { id: 'h', foreign: false }, { id: 'i-j', foreign: false },
    { id: 'real', foreign: false }, { id: 'k', foreign: true }, { id: 'l', foreign: true }, { id: 'm', foreign: true },
  ]);
});

test('区域划分', () => {
  assert.equal(areaOf('lib/node/serve.mjs'), 'lib/node');
  assert.equal(areaOf('lib/caps/llm.mjs'), 'lib/caps');
  assert.equal(areaOf('lib/driver.mjs'), 'lib');
  assert.equal(areaOf('lib/device-imu/shim.js'), 'lib');
  assert.equal(areaOf('host/inklab/state.js'), 'host');
  assert.equal(areaOf('eslint.config.mjs'), 'root');
});
