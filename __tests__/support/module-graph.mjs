// 仓库模块图扫描器：架构类测试共用（依赖方向、无环、可达性、导出有人用）。
// 用 ESLint 同款解析器 espree 读 AST，不靠正则——字符串、模板里长得像 import 的文本不会被误认。
// 只认静态字符串路径；运行时拼出来的路径（`/app/…`、`/runtimes/…`、带 ${} 的模板）按外部处理。
import { readFile } from 'node:fs/promises';
import { posix, relative, sep } from 'node:path';
import { parse, VisitorKeys } from 'espree';

import { ROOT, isLocalState, listSources } from './sources.mjs';

/** 浏览器里的绝对 URL 前缀 → 仓库目录（服务端把 lib/ 挂在 /host/lib/ 下）。 */
const URL_PREFIXES = [['/host/lib/', 'lib/'], ['/host/', 'host/'], ['/scenarios/', 'scenarios/']];

/** 把 import 说明符解析成仓库内相对路径；外部模块（node:、/app/…、/runtimes/…）返回 null。 */
export function resolveSpecifier(from, spec) {
  if (spec.startsWith('./') || spec.startsWith('../')) return posix.join(posix.dirname(from), spec);
  for (const [prefix, dir] of URL_PREFIXES) {
    if (spec.startsWith(prefix)) return dir + spec.slice(prefix.length);
  }
  return null;
}

/** 深度优先遍历；enter(node, 祖先链) 返回后再进子节点，leave 在子节点之后。 */
function walk(node, enter, leave, ancestors = []) {
  enter(node, ancestors);
  ancestors.push(node);
  for (const key of VisitorKeys[node.type] ?? []) {
    const child = node[key];
    if (Array.isArray(child)) for (const c of child) c && walk(c, enter, leave, ancestors);
    else if (child) walk(child, enter, leave, ancestors);
  }
  ancestors.pop();
  leave?.(node, ancestors);
}

/** 声明处绑定的所有标识符名（含解构）。 */
function bindingNames(pattern, out = []) {
  if (!pattern) return out;
  if (pattern.type === 'Identifier') out.push(pattern.name);
  else if (pattern.type === 'ObjectPattern') pattern.properties.forEach((p) => bindingNames(p.value ?? p.argument, out));
  else if (pattern.type === 'ArrayPattern') pattern.elements.forEach((e) => bindingNames(e, out));
  else if (pattern.type === 'AssignmentPattern') bindingNames(pattern.left, out);
  else if (pattern.type === 'RestElement') bindingNames(pattern.argument, out);
  return out;
}

const nameOf = (node) => node.name ?? node.value;

/** `import()` 取走了哪些导出：`const { a } = await import()`、`(await import()).a` 能确定，其余当作整个命名空间。 */
function dynamicImportNames(ancestors) {
  const await_ = ancestors.at(-1);
  const holder = ancestors.at(-2);
  if (await_?.type !== 'AwaitExpression' || !holder) return '*';
  if (holder.type === 'VariableDeclarator' && holder.id.type === 'ObjectPattern') {
    const names = holder.id.properties.map((p) => (p.type === 'Property' && !p.computed ? nameOf(p.key) : null));
    return names.includes(null) ? '*' : names;
  }
  if (holder.type === 'MemberExpression' && !holder.computed) return [holder.property.name];
  return '*';
}

/** 先按 ES 模块解析，不行再按经典脚本（注入页面的 shim 之类）。 */
function parseSource(source) {
  try {
    return { ast: parse(source, { ecmaVersion: 'latest', sourceType: 'module' }), sourceType: 'module' };
  } catch {
    return { ast: parse(source, { ecmaVersion: 'latest', sourceType: 'script' }), sourceType: 'script' };
  }
}

/** 脚本按 id 找元素时的几种写法：`$('x')`、`<文档>.getElementById('x')`、`<文档或元素>.querySelector*('…#x…')`、`.closest`、`.matches`。 */
const SELECTOR_METHODS = new Set(['querySelector', 'querySelectorAll', 'closest', 'matches']);

/**
 * 一次调用里字面量写出来的元素 id；foreign = 接收者不是裸 `document`（比如多玩家页伸进 iframe 的
 * `p.window.document`），取的不一定是本页的元素。实参不是字面量（含带 ${} 的模板）的不算。
 */
function elementIdsOf(call) {
  const [arg] = call.arguments;
  const text = arg?.type === 'Literal' && typeof arg.value === 'string' ? arg.value
    : arg?.type === 'TemplateLiteral' && arg.expressions.length === 0 ? arg.quasis[0].value.cooked : null;
  const callee = call.callee;
  if (text === null) return [];
  if (callee.type === 'Identifier' && callee.name === '$') return [{ id: text, foreign: false }];
  if (callee.type !== 'MemberExpression' || callee.computed) return [];
  const foreign = !(callee.object.type === 'Identifier' && callee.object.name === 'document');
  const method = callee.property.name;
  if (method === 'getElementById') return [{ id: text, foreign }];
  if (!SELECTOR_METHODS.has(method)) return [];
  // 属性选择器 `[data-x="#y"]` 里的 # 不是 id 选择器。
  return [...text.replace(/\[[^\]]*\]/g, '').matchAll(/#([A-Za-z_][\w-]*)/g)].map((m) => ({ id: m[1], foreign }));
}

/**
 * 解析一个模块。
 * imports: { spec, target, kind: 'static'|'dynamic'|'reexport', names: string[] | '*' }
 *   names 是被引用的导出名（'default' = 默认导出）；'*' = 整个命名空间（含无法确定具体名字的动态导入）。
 *   target 是仓库内相对路径，外部模块为 null。
 * exports: 对外暴露的名字（含 'default'）。reexportAll: `export * from` 的目标路径。
 * elementIds: 脚本按 id 取元素的字面量 { id, foreign }（取法见 elementIdsOf）。
 * hasHeader: 文件开头（可选的 shebang 之后）是不是一段注释。
 * references(name): 本模块自己引用 name 的次数——不含声明、导出清单、属性名、以及它自己函数体内的递归。
 */
export function parseModule(file, source) {
  const { ast, sourceType } = parseSource(source);

  const imports = [];
  const exports = [];
  const reexportAll = [];
  const elementIds = [];
  const add = (spec, kind, names) => imports.push({ spec, target: resolveSpecifier(file, spec), kind, names });

  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration') {
      const names = node.specifiers.map((s) => (s.type === 'ImportDefaultSpecifier' ? 'default'
        : s.type === 'ImportNamespaceSpecifier' ? '*' : nameOf(s.imported)));
      add(node.source.value, 'static', names.includes('*') ? '*' : names);
    } else if (node.type === 'ExportNamedDeclaration') {
      if (node.source) add(node.source.value, 'reexport', node.specifiers.map((s) => nameOf(s.local)));
      if (node.declaration?.id) exports.push(node.declaration.id.name);
      for (const d of node.declaration?.declarations ?? []) exports.push(...bindingNames(d.id));
      for (const s of node.specifiers) exports.push(nameOf(s.exported));
    } else if (node.type === 'ExportAllDeclaration') {
      add(node.source.value, 'reexport', '*');
      if (node.exported) exports.push(nameOf(node.exported));
      else reexportAll.push(resolveSpecifier(file, node.source.value));
    } else if (node.type === 'ExportDefaultDeclaration') {
      exports.push('default');
    }
  }

  const refs = new Map();
  const selfScope = new Map(); // 正在遍历的函数/类声明自己的名字 → 深度（函数体内对自己的引用不算「被用」）
  const enclosingName = (node) => {
    if ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && node.id) return node.id.name;
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') return node.id.name;
    return null;
  };
  const isReference = (node, parent) => {
    if (!parent) return true;
    switch (parent.type) {
      case 'MemberExpression': return parent.object === node || parent.computed;
      case 'Property': return parent.shorthand ? parent.value === node : (parent.value === node || parent.computed);
      case 'MethodDefinition': case 'PropertyDefinition': return parent.computed && parent.key === node;
      case 'FunctionDeclaration': case 'ClassDeclaration': return parent.id !== node;
      case 'VariableDeclarator': return parent.id !== node;
      case 'ExportSpecifier': case 'ImportSpecifier': case 'ImportDefaultSpecifier': case 'ImportNamespaceSpecifier':
      case 'LabeledStatement': case 'BreakStatement': case 'ContinueStatement': case 'MetaProperty': return false;
      default: return true;
    }
  };
  walk(ast, (node, ancestors) => {
    const parent = ancestors.at(-1);
    const self = enclosingName(node);
    if (self) selfScope.set(self, (selfScope.get(self) ?? 0) + 1);
    if (node.type === 'ImportExpression' && node.source.type === 'Literal' && typeof node.source.value === 'string') {
      add(node.source.value, 'dynamic', dynamicImportNames(ancestors));
    }
    if (node.type === 'CallExpression') elementIds.push(...elementIdsOf(node));
    if (node.type === 'Identifier' && isReference(node, parent) && !selfScope.get(node.name)) {
      refs.set(node.name, (refs.get(node.name) ?? 0) + 1);
    }
  }, (node) => {
    const self = enclosingName(node);
    if (self) selfScope.set(self, selfScope.get(self) - 1);
  });

  return {
    file,
    sourceType,
    imports,
    exports: [...new Set(exports)],
    reexportAll,
    elementIds,
    hasHeader: /^(?:#![^\n]*\n)?\s*(?:\/\/|\/\*)/.test(source),
    references: (name) => refs.get(name) ?? 0,
  };
}

/**
 * 源码里某个对象字面量的键：`find(node)` 对要读的节点返回它的 ObjectExpression，其余返回 null；没找到返回 null。
 * 含 getter、方法与简写。字面量里有展开或计算键就抛错——静态读不出完整键集，得改成显式写法。
 */
export function objectLiteralKeys(source, find) {
  const { ast } = parseSource(source);
  let keys = null;
  walk(ast, (node) => {
    const literal = find(node);
    if (!literal) return;
    keys ??= [];
    for (const property of literal.properties) {
      if (property.type !== 'Property' || property.computed) {
        throw new Error(`对象字面量含展开或计算键，静态读不出完整键集：${source.slice(property.start, property.end)}`);
      }
      keys.push(nameOf(property.key));
    }
  });
  return keys;
}

const SEARCH_PARAM_METHODS = new Set(['get', 'getAll', 'has', 'set', 'append', 'delete']);

/** 字符串字面量，或没有插值的模板字符串；其余返回 null。 */
function literalText(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

/**
 * 源码里读写的 URL 查询参数名（已排序去重）：URLSearchParams 实例上 get/getAll/has/set/append/delete 的字符串字面量实参。
 * 「URLSearchParams 实例」= `new URLSearchParams(…)`、任何东西的 `.searchParams`，以及绑定到它们的变量：
 * 声明、赋值（含 `??=`）、对 `searchParams` 的解构（含改名与默认值）、别名（`const p = q`，须写在 q 之后）；变量不分作用域，同名变量会互相串。
 * 已知盲区（靠登记表与人工对账兜底）：实参不是字面量（`params.has(name)`）、函数形参上的读取、
 * `location.search.includes('x=')` 这类字符串匹配、藏在字符串里的代码（CDP 的 eval 文本）。
 */
export function searchParamNames(source) {
  const { ast } = parseSource(source);
  const bound = new Set();
  const isInstance = (node) => (node.type === 'Identifier' && bound.has(node.name))
    || (node.type === 'NewExpression' && node.callee.name === 'URLSearchParams')
    || (node.type === 'MemberExpression' && !node.computed && node.property.name === 'searchParams');
  walk(ast, (node) => {
    const [target, value] = node.type === 'VariableDeclarator' ? [node.id, node.init]
      : node.type === 'AssignmentExpression' ? [node.left, node.right] : [];
    if (target?.type === 'Identifier' && value && isInstance(value)) bound.add(target.name);
    if (target?.type !== 'ObjectPattern') return;
    for (const property of target.properties) {
      if (property.type === 'Property' && !property.computed && nameOf(property.key) === 'searchParams') {
        for (const name of bindingNames(property.value)) bound.add(name);
      }
    }
  });
  const names = new Set();
  walk(ast, (node) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return;
    const { object, property } = node.callee;
    const name = literalText(node.arguments[0]);
    if (name !== null && SEARCH_PARAM_METHODS.has(property.name) && isInstance(object)) names.add(name);
  });
  return [...names].sort();
}

/** 源码里所有字符串字面量的值（不含模板）。 */
export function stringLiterals(source) {
  const { ast } = parseSource(source);
  const values = new Set();
  walk(ast, (node) => { if (node.type === 'Literal' && typeof node.value === 'string') values.add(node.value); });
  return values;
}

const DEVICE_API = '/api/device/';

/** 字符串字面量，或模板：第一个插值之前的静态文本（open = 后面还有插值，只知道前缀）；其余返回 null。 */
function staticText(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return { text: node.value, open: false };
  if (node?.type === 'TemplateLiteral') return { text: node.quasis[0].value.cooked, open: node.expressions.length > 0 };
  return null;
}

/** 表达式可能取到的静态文本：字面量、模板，以及三元的两个分支。 */
function staticChoices(node) {
  if (node?.type === 'ConditionalExpression') return [...staticChoices(node.consequent), ...staticChoices(node.alternate)];
  const text = staticText(node);
  return text ? [text] : [];
}

/**
 * 页面脚本对真机接口（/api/device/*）的调用，按出现顺序：{ route, open, method }。
 * `api(路由[, 请求体])` 一个实参是 GET、两个是 POST；`pushAction(路由[, 请求体])` 一律 POST；
 * 任何以 `/api/device/` 开头的字符串或模板也算一次调用，但方法读不出来（method 为 null）。
 * 路由可以是字面量、模板、三元的两个分支；模板带插值时 open 为 true，route 只是前缀。
 * 已知盲区：路由不是字面量的调用读不到（`api(route)`、`'/api/device/' + name`）；`api` 被起别名、`bind` 或被局部变量遮蔽也读不到。
 * 眼下 `pushAction` 里那句 `api(route, body)` 就靠它的调用方（`pushAction('push')`）登记。
 */
export function deviceCallRoutes(source) {
  const { ast } = parseSource(source);
  const calls = [];
  walk(ast, (node) => {
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && (node.callee.name === 'api' || node.callee.name === 'pushAction')) {
      const method = node.callee.name === 'pushAction' || node.arguments.length > 1 ? 'POST' : 'GET';
      for (const { text, open } of staticChoices(node.arguments[0])) calls.push({ route: text, open, method });
    }
    const text = staticText(node);
    if (text?.text.startsWith(DEVICE_API) && text.text.length > DEVICE_API.length) {
      calls.push({ route: text.text.slice(DEVICE_API.length), open: text.open, method: null });
    }
  });
  return calls;
}

/**
 * 真机 HTTP 面的路由表（device-http.mjs 的 handler）认得哪些路由：{ exact, prefixes }，各是 Map<路由, Set<'GET'|'POST'>>。
 * 认 `route === '…'`、`route.startsWith('…')` 与 `url.pathname === '/api/device/…'`；和 `req.method === 'GET'` 写在同一个 `&&` 里的是 GET，
 * 其余在 405 守卫之后，是 POST。被 `!` 否定的 `startsWith`（令牌豁免名单）不是路由。
 * 依赖 handler 里叫 `route` 的变量和 if / else if / `&&` 的形状：换了变量名或改成 switch，读到的表几乎是空的（契约测试的下限断言先报）；
 * 方法只认同一个 `&&` 里的 `req.method === 'GET'`。
 */
export function deviceHandledRoutes(source) {
  const { ast } = parseSource(source);
  const exact = new Map();
  const prefixes = new Map();
  const add = (table, route, method) => {
    if (!table.has(route)) table.set(route, new Set());
    table.get(route).add(method);
  };
  const isMethodGet = (node) => node.type === 'BinaryExpression' && node.operator === '==='
    && node.left.type === 'MemberExpression' && node.left.property.name === 'method' && node.right.value === 'GET';
  const hasMethodGet = (logical) => {
    let found = false;
    walk(logical, (node) => { if (isMethodGet(node)) found = true; });
    return found;
  };
  walk(ast, (node, ancestors) => {
    let route = null;
    let table = null;
    if (node.type === 'BinaryExpression' && node.operator === '===' && node.right.type === 'Literal' && typeof node.right.value === 'string') {
      const { left, right } = node;
      if (left.type === 'Identifier' && left.name === 'route') { route = right.value; table = exact; }
      else if (left.type === 'MemberExpression' && left.object.name === 'url' && left.property.name === 'pathname' && right.value.startsWith(DEVICE_API)) {
        route = right.value.slice(DEVICE_API.length); table = exact;
      }
    } else if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.object.name === 'route'
      && node.callee.property.name === 'startsWith' && literalText(node.arguments[0]) !== null) {
      route = literalText(node.arguments[0]); table = prefixes;
    }
    if (route === null || ancestors.at(-1)?.type === 'UnaryExpression') return;
    add(table, route, ancestors.some((a) => a.type === 'LogicalExpression' && a.operator === '&&' && hasMethodGet(a)) ? 'GET' : 'POST');
  });
  return { exact, prefixes };
}

/** 扫描整个仓库的 JS 源码，返回 Map<相对路径, 模块信息>；node_modules / 本机状态目录 / 报告目录不进。 */
export async function scanRepo() {
  const posixRel = (path) => relative(ROOT, path).split(sep).join('/');
  const files = await listSources(ROOT, isLocalState);
  const modules = new Map();
  for (const path of files) {
    const rel = posixRel(path);
    modules.set(rel, parseModule(rel, await readFile(path, 'utf8')));
  }
  return modules;
}

/** 模块 file 在仓库内的依赖目标（静态、动态、re-export 都算；外部模块与不在图里的目标不算）。 */
export function dependenciesOf(modules, file) {
  const targets = new Set();
  for (const edge of modules.get(file).imports) if (edge.target && modules.has(edge.target)) targets.add(edge.target);
  for (const target of modules.get(file).reexportAll) if (modules.has(target)) targets.add(target);
  return targets;
}

/** 强连通分量里不止一个模块（或自引用）的环，Tarjan。每个环按文件名排序。 */
export function findCycles(modules) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const cycles = [];
  let counter = 0;
  const visit = (file) => {
    index.set(file, counter);
    low.set(file, counter++);
    stack.push(file);
    onStack.add(file);
    for (const dep of dependenciesOf(modules, file)) {
      if (!index.has(dep)) {
        visit(dep);
        low.set(file, Math.min(low.get(file), low.get(dep)));
      } else if (onStack.has(dep)) {
        low.set(file, Math.min(low.get(file), index.get(dep)));
      }
    }
    if (low.get(file) !== index.get(file)) return;
    const component = [];
    let top;
    do {
      top = stack.pop();
      onStack.delete(top);
      component.push(top);
    } while (top !== file);
    if (component.length > 1 || dependenciesOf(modules, file).has(file)) cycles.push(component.sort());
  };
  for (const file of [...modules.keys()].sort()) if (!index.has(file)) visit(file);
  return cycles;
}

/** 从 entries 出发沿依赖边能走到的全部模块（含 entries 自己）。 */
export function reachableFrom(modules, entries) {
  const seen = new Set();
  const queue = entries.filter((file) => modules.has(file));
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...dependenciesOf(modules, file));
  }
  return seen;
}

/** 模块所属的区域：lib/node、lib/caps、其余按顶层目录；根目录文件为 root。 */
export function areaOf(file) {
  if (file.startsWith('lib/node/')) return 'lib/node';
  if (file.startsWith('lib/caps/')) return 'lib/caps';
  return file.includes('/') ? file.split('/')[0] : 'root';
}

/** 产品代码：排除测试与示例工程。 */
export const isProduct = (file) => !file.startsWith('__tests__/') && !file.startsWith('fixtures/');
