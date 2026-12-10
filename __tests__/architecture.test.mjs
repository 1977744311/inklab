// 仓库级架构规则：把已确立的工程规范变成会失败的测试，防止已消除的混乱被悄悄带回来。
// 规则表与检查函数在 support/architecture-rules.mjs（architecture-rules.test.mjs 证明它们抓得到违规），
// 模块图来自 support/module-graph.mjs（espree 解析 AST）。治理背景与决策见 docs/architecture/。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';

import { ROOT, isLocalState, listFiles } from './support/sources.mjs';
import { scanRepo, findCycles, resolveSpecifier } from './support/module-graph.mjs';
import {
  danglingImports, missingNamedImports, layerViolations, browserViolations, nonBuiltinImports, orphanModules, unusedExports,
  missingPublicSurface, unresolvedElementIds, modulesWithoutHeader,
} from './support/architecture-rules.mjs';

const repo = scanRepo();

/** host/*.html：每张页面的 <script src> 入口（浏览器页面的入口）与 HTML 里写的 id。 */
async function htmlPages() {
  const pages = [];
  for (const path of await listFiles(join(ROOT, 'host'))) {
    if (!path.endsWith('.html')) continue;
    const file = relative(ROOT, path);
    const html = (await readFile(path, 'utf8')).replace(/<!--[\s\S]*?-->/g, '');
    pages.push({
      file,
      entries: [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)]
        .map((m) => resolveSpecifier(file, m[1])).filter(Boolean),
      ids: new Set([...html.matchAll(/(?<![\w:-])id\s*=\s*["']([^"']+)["']/g)].map((m) => m[1])),
    });
  }
  return pages;
}

// ── 仓库卫生 ─────────────────────────────────────────────────────────────

const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.aix', '.wasm', '.ttf', '.otf']);

test('文本源码里不许有 NUL 字节：它会让 git / rg / diff 把整个文件当二进制，改动再也看不见', async () => {
  const files = (await listFiles(ROOT, isLocalState))
    .filter((path) => !BINARY_EXTENSIONS.has(extname(path).toLowerCase()));
  assert.ok(files.length > 100, `扫描到的文件太少（${files.length}），目录结构变了？`);
  const offenders = [];
  for (const file of files) {
    if ((await readFile(file)).includes(0)) offenders.push(relative(ROOT, file));
  }
  assert.deepEqual(offenders, [], '需要 NUL 作分隔符时写转义 \\0，不要把字面 NUL 存进源码');
});

// ── 模块图 ───────────────────────────────────────────────────────────────

test('仓库内的每个 import 都能解析到一个文件', async () => {
  const modules = await repo;
  assert.ok(modules.size > 100, `扫描到的模块太少（${modules.size}），目录结构变了？`);
  assert.deepEqual(danglingImports(modules), []);
});

test('每个命名导入都对得上目标模块的导出：缺一个名字，浏览器里整张模块图就装不起来', async () => {
  assert.deepEqual(missingNamedImports(await repo), []);
});

test('模块之间没有循环依赖（静态、动态 import 都算）', async () => {
  assert.deepEqual(findCycles(await repo).map((cycle) => cycle.join(' ↔ ')), []);
});

test('依赖方向：只许朝下（bin → lib/node → lib → lib/caps；host → lib、scenarios）', async () => {
  assert.deepEqual(layerViolations(await repo), []);
});

test('浏览器侧代码只用 web 标准 API：不 import Node 内置模块与包名，不碰 Buffer / process', async () => {
  assert.deepEqual(browserViolations(await repo), []);
});

test('Node 侧只 import node: 内置与仓库内文件：包没有运行时依赖', async () => {
  assert.deepEqual(nonBuiltinImports(await repo), []);
});

test('每个产品模块都能从某个入口走到：没人 import 的模块是死文件，或只靠副作用生效而静默失效', async () => {
  const entries = (await htmlPages()).flatMap((page) => page.entries);
  assert.deepEqual(orphanModules(await repo, entries), [], '入口：bin/、scripts/、host/*.html 的 <script>，以及 EXTRA_ENTRIES');
});

test('每个产品模块以一段职责说明开头：打开文件先看到它负责什么', async () => {
  assert.deepEqual(modulesWithoutHeader(await repo), [], '在文件开头（shebang 之后）写一行「文件名 — 它负责什么」');
});

test('脚本按 id 取的元素都在页面 HTML 里：改了一边忘了另一边，要等那个面板被用到才炸', async () => {
  assert.deepEqual(unresolvedElementIds(await repo, await htmlPages()), [], '页面里没有这个 id：改名后两边没对上？');
});

// ── 公开面 ───────────────────────────────────────────────────────────────

test('公开面（下游实测在用的导出）都还在：改名或删除会弄坏下游产品仓库', async () => {
  assert.deepEqual(missingPublicSurface(await repo), []);
});

test('每个导出都有人用：产品代码 import、本模块自用，或登记在 PUBLIC_SURFACE；只靠测试续命的是死代码', async () => {
  assert.deepEqual(unusedExports(await repo), [], '删掉它（连同只测它的用例），或在 PUBLIC_SURFACE 里写明谁在用');
});
