// 架构规则本身的单测：用合成的小模块图证明每条规则真的抓得到违规、也不误伤合规写法。
// 规则要是悄悄失效（扫描器改坏、表被误改），architecture.test.mjs 会继续全绿——这里负责兜住。
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseModule } from './support/module-graph.mjs';
import {
  danglingImports, missingNamedImports, layerViolations, browserViolations, nonBuiltinImports, orphanModules, unusedExports,
  missingPublicSurface, unresolvedElementIds, modulesWithoutHeader,
} from './support/architecture-rules.mjs';

/** { 路径: 源码 } → 模块图。 */
const graph = (files) => new Map(Object.entries(files).map(([file, source]) => [file, parseModule(file, source)]));

test('悬空 import：指向不存在的文件才算，外部模块与登记过的例外不算', () => {
  const modules = graph({
    'lib/a.mjs': "import './missing.mjs'; import 'node:fs'; import './b.mjs'; import '/app/x.mjs';",
    'lib/b.mjs': '',
    'lib/device-imu/shim.js': "import config from './imu-config.js';",
  });
  assert.deepEqual(danglingImports(modules), ['lib/a.mjs -> ./missing.mjs']);
});

test('命名导入：目标没导出这个名字才算（含 default 与 re-export）；`export *` 转出的算有、默认导出不经它转出；命名空间 import、动态 import、外部模块不查', () => {
  const modules = graph({
    'lib/a.mjs': 'export const x = 1; export function f() {} export default function d() {} const hidden = 1; export { hidden as shown };',
    'lib/barrel.mjs': "export * from './a.mjs'; export * as ns from './a.mjs'; export { x as renamed } from './a.mjs';",
    'lib/more.mjs': 'export const extra = 1;',
    'lib/twin.mjs': "export * from './a.mjs'; export * from './more.mjs';",
    'lib/empty.mjs': '',
    'lib/loop1.mjs': "export * from './loop2.mjs'; export const one = 1;",
    'lib/loop2.mjs': "export * from './loop1.mjs'; export const two = 2;",
    'lib/ok.mjs': [
      "import d, { x, f, shown, default as again } from './a.mjs';",
      "import { x as alias, f as viaBarrel, ns, renamed } from './barrel.mjs';",
      "import { one, two } from './loop1.mjs';",
      "import { x as fromFirstStar, extra } from './twin.mjs';",
      "import * as everything from './a.mjs';",
      "const { missingButDynamic } = await import('./a.mjs');",
      "import { fromOutside } from 'node:fs'; import { fromApp } from '/app/x.mjs'; import { notInGraph } from './nowhere.mjs';",
    ].join('\n'),
    'lib/bad.mjs': [
      "import { gone, x } from './a.mjs';",
      "import { f, secondGone } from './a.mjs';",
      "import { shownn } from './a.mjs';",
      "import wanted from './barrel.mjs';",
      "export { alsoGone } from './a.mjs';",
      "import { three } from './loop2.mjs';",
      "import { nothing } from './empty.mjs';",
    ].join('\n'),
  });
  assert.deepEqual(missingNamedImports(modules).sort(), [
    'lib/bad.mjs → lib/a.mjs#alsoGone',
    'lib/bad.mjs → lib/a.mjs#gone',
    'lib/bad.mjs → lib/a.mjs#secondGone',
    'lib/bad.mjs → lib/a.mjs#shownn',
    'lib/bad.mjs → lib/barrel.mjs#default',
    'lib/bad.mjs → lib/empty.mjs#nothing',
    'lib/bad.mjs → lib/loop2.mjs#three',
  ]);
});

test('依赖方向：lib 不许依赖 lib/node，host 不许依赖 lib/node，产品代码不许依赖测试', () => {
  const modules = graph({
    'lib/a.mjs': "import './node/n.mjs'; import './caps/c.mjs';",
    'lib/node/n.mjs': "import '../a.mjs';",
    'lib/caps/c.mjs': "import '../a.mjs';",
    'host/h.js': "import '/host/lib/node/n.mjs'; import '/host/lib/a.mjs';",
    'bin/b.mjs': "import '../lib/node/n.mjs'; import '../lib/a.mjs';",
    'lib/t.mjs': "import '../__tests__/t.test.mjs';",
    '__tests__/t.test.mjs': "import '../lib/a.mjs'; import '../lib/node/n.mjs';",
  });
  assert.deepEqual(layerViolations(modules).sort(), [
    'bin/b.mjs → lib/a.mjs',
    'host/h.js → lib/node/n.mjs',
    'lib/a.mjs → lib/node/n.mjs',
    'lib/caps/c.mjs → lib/a.mjs',
    'lib/t.mjs → __tests__/t.test.mjs',
  ]);
});

test('依赖方向：没登记的新顶层目录要先登记', () => {
  const found = layerViolations(graph({ 'tools/x.mjs': '' }));
  assert.equal(found.length, 1);
  assert.match(found[0], /tools\/x\.mjs：未登记的区域「tools」/);
});

test('浏览器侧：node: 内置、包名、Buffer、process 都不行；相对路径、绝对 URL、运行时提供的模块可以', () => {
  const modules = graph({
    'lib/a.mjs': "import fs from 'node:fs'; import pkg from 'left-pad'; import './b.mjs'; import '/app/x.mjs'; const b = Buffer.from([]); const e = process.env;",
    'lib/b.mjs': 'const ok = new Uint8Array(1); export { ok };',
    'lib/device-imu/shim.js': "import wx from 'wx'; import other from 'wx2'; wx.x();",
    'lib/node/n.mjs': "import fs from 'node:fs'; Buffer.from([]);",
  });
  assert.deepEqual(browserViolations(modules).sort(), [
    'lib/a.mjs：import left-pad',
    'lib/a.mjs：import node:fs',
    'lib/a.mjs：引用了 Node 全局 Buffer',
    'lib/a.mjs：引用了 Node 全局 process',
    'lib/device-imu/shim.js：import wx2',
  ]);
});

test('Node 侧：node: 内置与相对路径可以，裸包名不行；浏览器侧归 browserViolations，不重复报；测试、配置不管', () => {
  const modules = graph({
    'lib/node/n.mjs': "import fs from 'node:fs'; import pkg from 'left-pad'; import './m.mjs'; import('lodash');",
    'lib/node/m.mjs': '',
    'bin/b.mjs': "import 'esbuild'; import 'node:path';",
    'scripts/s.mjs': "import 'minimist';",
    'lib/a.mjs': "import 'left-pad';",
    '__tests__/t.test.mjs': "import 'espree';",
    'eslint.config.mjs': "import js from '@eslint/js';",
  });
  assert.deepEqual(nonBuiltinImports(modules).sort(), [
    'bin/b.mjs：import esbuild',
    'lib/node/n.mjs：import left-pad',
    'lib/node/n.mjs：import lodash',
    'scripts/s.mjs：import minimist',
  ]);
});

test('浏览器侧：注释与字符串里提到 Buffer / process / node: 不算', () => {
  const modules = graph({ 'lib/a.mjs': "// 见 process.env 与 node:fs\n/* Buffer */\nconst s = 'process.env Buffer node:fs'; export { s };" });
  assert.deepEqual(browserViolations(modules), []);
});

test('孤儿模块：从 bin / 页面入口 / 登记入口都走不到的产品模块；测试与示例工程不算', () => {
  const modules = graph({
    'bin/cli.mjs': "import '../lib/node/used.mjs';",
    'lib/node/used.mjs': "await import('../a.mjs');",
    'lib/a.mjs': '',
    'lib/orphan.mjs': "import './a.mjs';",
    'host/page.js': "import '/host/lib/viaPage.mjs';",
    'lib/viaPage.mjs': '',
    'lib/node/scenario-hooks.mjs': '',
    '__tests__/x.test.mjs': "import '../lib/orphan.mjs';",
    'fixtures/app/x.mjs': '',
  });
  assert.deepEqual(orphanModules(modules, ['host/page.js']), ['lib/orphan.mjs']);
});

test('没人用的导出：产品 import、本模块自用、公开面登记都算有人用；只有测试 import 且自己不用的是死代码', () => {
  const modules = graph({
    'lib/a.mjs': [
      'export const importedByProduct = 1;',
      'export const usedInside = 2;',
      'export const registered = 3;',
      'export const nobody = 4;',
      'export const onlyTests = 5;',
      'export const testSeam = 6;',
      'export const user = usedInside + testSeam;',
      'export function recursive(n) { return n ? recursive(n - 1) : 0; }',
    ].join('\n'),
    'lib/b.mjs': "import { importedByProduct, user } from './a.mjs'; console.log(importedByProduct, user);",
    '__tests__/a.test.mjs': "import { onlyTests, testSeam } from '../lib/a.mjs'; console.log(onlyTests, testSeam);",
  });
  const surface = { 'lib/a.mjs': { names: ['registered'], by: '测试' } };
  assert.deepEqual(unusedExports(modules, surface).sort(), ['lib/a.mjs#nobody', 'lib/a.mjs#onlyTests', 'lib/a.mjs#recursive']);
});

test('没人用的导出：命名空间式 import() 视为用了全部；re-export 算用了源头', () => {
  const modules = graph({
    'lib/a.mjs': 'export const x = 1; export const y = 2;',
    'lib/b.mjs': "const whole = await import('./a.mjs'); console.log(whole);",
    'lib/c.mjs': 'export const p = 1;',
    'lib/d.mjs': "export { p } from './c.mjs';",
    'lib/e.mjs': "import { p } from './d.mjs'; console.log(p);",
  });
  assert.deepEqual(unusedExports(modules, {}), []);
});

test('按 id 取元素：本页取法要在这张页面里有；跨文档取法任何一张页面有就行；只查从页面入口走得到的模块', () => {
  const modules = graph({
    'host/a.js': [
      "import './shared.js';",
      "$('present'); $('gone'); document.getElementById('gone-too'); document.querySelector('#gone-sel .k');",
      "frame.contentDocument.getElementById('only-on-b'); p.window.document.getElementById('nowhere'); $(dynamic);",
    ].join('\n'),
    'host/b.js': "$('only-on-b'); $('present');",
    'host/shared.js': "$('both');",
    'host/unreached.js': "$('anything');",
  });
  const pages = [
    { file: 'host/one.html', entries: ['host/a.js'], ids: new Set(['present', 'both']) },
    { file: 'host/two.html', entries: ['host/b.js', 'host/shared.js'], ids: new Set(['only-on-b']) },
  ];
  assert.deepEqual(unresolvedElementIds(modules, pages), [
    'host/a.js → #gone-sel（host/one.html）',
    'host/a.js → #gone-too（host/one.html）',
    'host/a.js → #gone（host/one.html）',
    'host/a.js → #nowhere',
    'host/b.js → #present（host/two.html）',
    'host/shared.js → #both（host/two.html）',
  ]);
});

test('职责说明：文件开头（shebang 之后）是注释才算；import 之后的注释、空文件不算；测试、示例工程、仓库根配置不管', () => {
  const modules = graph({
    'lib/line.mjs': '// line.mjs — 说明\nexport const a = 1;',
    'lib/block.mjs': '/** 说明 */\nexport const b = 1;',
    'lib/blank-first.mjs': '\n\n// 前面有空行也行\nexport const c = 1;',
    'bin/shebang.mjs': '#!/usr/bin/env node\n// shebang 之后的说明\nimport \'../lib/line.mjs\';',
    'lib/late.mjs': "import './line.mjs';\n// 说明在 import 之后：不算\nexport const d = 1;",
    'bin/shebang-bare.mjs': "#!/usr/bin/env node\nimport '../lib/line.mjs';",
    'lib/empty.mjs': '',
    'lib/code-first.mjs': 'export const e = 1; // 行尾注释不算开头',
    '__tests__/x.test.mjs': 'export const t = 1;',
    'fixtures/app/a.js': 'export const f = 1;',
    'eslint.config.mjs': 'export default [];',
  });
  assert.deepEqual(modulesWithoutHeader(modules), ['bin/shebang-bare.mjs', 'lib/code-first.mjs', 'lib/empty.mjs', 'lib/late.mjs']);
});

test('公开面表里的名字必须真实存在', () => {
  const modules = graph({ 'lib/a.mjs': 'export const here = 1;' });
  assert.deepEqual(missingPublicSurface(modules, {
    'lib/a.mjs': { names: ['here', 'gone'], by: '测试' },
    'lib/missing.mjs': { names: ['x'], by: '测试' },
  }), ['lib/a.mjs#gone', 'lib/missing.mjs：文件不存在']);
});
