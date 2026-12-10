// 仓库级架构规则：规则表 + 对「模块图」的纯检查函数（返回违规描述数组，空数组 = 干净）。
// architecture.test.mjs 把它们跑在真实仓库上；architecture-rules.test.mjs 用合成的小图证明它们真的能抓到违规。
// 改动架构（新增区域、放宽依赖方向、登记入口）就改这里的表，并在 docs/architecture/adr/ 留一条决策。
import { dependenciesOf, reachableFrom, areaOf, isProduct } from './module-graph.mjs';

/** 依赖方向：区域 → 允许依赖的区域（只许朝下）。测试、示例工程、仓库根配置不受限，但产品代码不许依赖它们。 */
export const LAYERS = {
  bin: ['lib/node'],
  'lib/node': ['lib/node', 'lib', 'lib/caps'],
  lib: ['lib', 'lib/caps'],
  'lib/caps': ['lib/caps'],
  host: ['host', 'lib', 'lib/caps', 'scenarios'],
  scenarios: ['scenarios'],
  scripts: [],
};

/** 浏览器会加载的区域（AGENTS.md 不变量 2）：只能用 web 标准 API。 */
export const BROWSER_AREAS = ['lib', 'lib/caps', 'host', 'scenarios'];

/** 不经 import 边也「有人用」的模块，各写明怎么被用上的。 */
export const EXTRA_ENTRIES = {
  'lib/device-imu/shim.js': '当文本读入，注入调试包（lib/node/imu-build.mjs）',
  'lib/node/scenario-hooks.mjs': '由 device-scenarios 用 module.register() 注册为 Node 加载器钩子',
};

/** 由 Ink 引擎 / 真机运行时（而非浏览器或 Node）提供的模块：允许出现在浏览器侧文件里。 */
export const RUNTIME_PROVIDED = {
  'lib/device-imu/shim.js': ['wx'],
};

/** 允许在仓库内解析不到的 import。 */
export const UNRESOLVED_OK = {
  'lib/device-imu/shim.js -> ./imu-config.js': '注入调试包后，与构建时在同目录生成的 imu-config.js 相邻',
};

/**
 * 公开面：被仓库之外的代码按名字取用的导出。改名或删除它们会弄坏下游，先读 docs/architecture/adr/0002。
 * 证据来自对同级 aiui-* 产品仓库的实测扫描（经 `@aiui/inklab/lib/*`、`.cache/inklab/…` 副本、
 * 浏览器页面里的 `import('/host/…')`），以及文档、加载器与生成代码的约定。
 * 表里的名字必须真实存在（architecture.test.mjs 校验），也因此不会被「导出没人用」规则当成死代码。
 */
export const PUBLIC_SURFACE = {
  // 下游 Node 侧脚本与单测
  'lib/driver.mjs': { names: ['createDriver'], by: '下游 e2e 单测' },
  'lib/caps/llm.mjs': { names: ['cassetteKey', 'normalizeRequestBody'], by: '下游手算 LLM 录像带键（build-cassette 脚本、单测）' },
  'lib/caps/bluetooth.mjs': { names: ['createBluetoothSimulator'], by: '下游 BLE 场景单测' },
  'lib/caps/media.mjs': { names: ['createMediaCapabilities'], by: '下游相机契约单测' },
  'lib/aix.mjs': { names: ['listAixEntries', 'readAix', 'toBundleFiles', 'versionOf'], by: '下游发布包校验单测' },
  'lib/bundle.mjs': { names: ['isTextPath', 'buildManifest', 'validateManifest'], by: '下游发布包校验单测' },
  'lib/node/serve.mjs': { names: ['createInkLabServer'], by: '下游脚本嵌入宿主服务；还在用旧参数名 appDir' },
  'lib/node/e2e.mjs': { names: ['buildPageUrl'], by: '下游脚本拼页面 URL' },
  'lib/node/e2e-browser.mjs': { names: ['createCdp', 'launchChrome', 'waitForHostReady', 'evalInPage'], by: '下游脚本驱动 Chrome' },
  // 下游场景脚本在浏览器页面里 import()
  'lib/lighting.mjs': { names: ['compositePreviewCanvas'], by: '下游场景脚本合成截图' },
  'host/inklab/state.js': { names: ['state'], by: '下游场景脚本读 previewMode / lighting / stages' },
  'host/inklab/recording.js': { names: ['stageRecorder'], by: '下游场景脚本读录制状态' },
  // 文档化的入口
  'lib/node/engine-version.mjs': { names: ['extractEngineVersion'], by: 'docs/guide.md 的引擎版本核对命令' },
  // 被运行时按名字取用
  'lib/node/scenario-hooks.mjs': { names: ['initialize', 'resolve'], by: 'Node 加载器钩子，由 module.register() 按名字调用' },
  'lib/device-imu/shim.js': {
    names: ['AbsoluteOrientationSensor', 'Accelerometer', 'Gyroscope', 'Magnetometer'],
    by: 'imu-build 在调试包里生成的 import 语句',
  },
};

/**
 * 自动化面：下游场景脚本与 CDP 脚本经 `window.__inklab`（宿主的 `state`）按名取用的成员，证据同上（ADR-0002）。
 * 表里的名字必须真实定义在宿主里（automation-surface.test.mjs 校验）；改名或删除先读 ADR-0002。
 */
export const AUTOMATION_SURFACE = {
  names: ['stages', 'recording', 'driver', 'previewMode', 'lighting', 'startRecording', 'stopRecording', 'runScenario', 'press'],
  by: '下游场景脚本与 CDP 脚本',
};

/** 仓库内说明符指向了不存在的文件。 */
export function danglingImports(modules) {
  const found = [];
  for (const m of modules.values()) {
    for (const edge of m.imports) {
      if (edge.target && !modules.has(edge.target) && !(`${m.file} -> ${edge.spec}` in UNRESOLVED_OK)) {
        found.push(`${m.file} -> ${edge.spec}`);
      }
    }
  }
  return found;
}

/** 模块 file 对外的全部名字：自己的导出，加上 `export * from` 转出的（默认导出不经 `export *` 转出）。 */
function exportedNames(modules, file, seen = new Set()) {
  if (seen.has(file)) return new Set();
  seen.add(file);
  const mod = modules.get(file);
  const names = new Set(mod.exports);
  for (const target of mod.reexportAll) {
    if (!modules.has(target)) continue;
    for (const name of exportedNames(modules, target, seen)) if (name !== 'default') names.add(name);
  }
  return names;
}

/**
 * 命名导入在目标模块里找不到。浏览器按名字链接模块，缺一个名字整张模块图就装不起来（SyntaxError）；
 * 而 host/ 下的模块一导入就读 DOM、Node 里装载不了，这类错只有真浏览器的 e2e 才暴露。
 * 只看静态 import 与 `export … from`。动态 import 取不到名字得到的是 undefined，不是链接错误，
 * 而读 `import()` 结果的写法里「可选探测」与「写错了」分不开，不在检查范围。
 * 也不查两条 `export *` 带来同名不同绑定的冲突（同样是链接错误）：产品代码里没人用 `export *`。
 * 默认导入与命名空间同写的 `import d, * as ns from …` 整条边按命名空间算、不查 `d`：仓库里没有这种写法。
 */
export function missingNamedImports(modules) {
  const found = [];
  for (const m of modules.values()) {
    for (const edge of m.imports) {
      if (edge.kind === 'dynamic' || edge.names === '*' || !edge.target || !modules.has(edge.target)) continue;
      const have = exportedNames(modules, edge.target);
      for (const name of edge.names) if (!have.has(name)) found.push(`${m.file} → ${edge.target}#${name}`);
    }
  }
  return found;
}

/** 违反依赖方向的边，以及没登记的区域。 */
export function layerViolations(modules) {
  const found = [];
  for (const m of modules.values()) {
    const area = areaOf(m.file);
    if (!isProduct(m.file) || area === 'root') continue;
    const allowed = LAYERS[area];
    if (!allowed) {
      found.push(`${m.file}：未登记的区域「${area}」，先在 LAYERS 里登记它能依赖谁`);
      continue;
    }
    for (const target of dependenciesOf(modules, m.file)) {
      if (!allowed.includes(areaOf(target))) found.push(`${m.file} → ${target}`);
    }
  }
  return found;
}

/** 浏览器侧代码里的 Node 依赖：Node 内置模块、包名、Buffer / process 全局。 */
export function browserViolations(modules) {
  const found = [];
  for (const m of modules.values()) {
    if (!BROWSER_AREAS.includes(areaOf(m.file))) continue;
    for (const edge of m.imports) {
      const external = !edge.spec.startsWith('.') && !edge.spec.startsWith('/');
      if (external && !RUNTIME_PROVIDED[m.file]?.includes(edge.spec)) found.push(`${m.file}：import ${edge.spec}`);
    }
    for (const name of ['Buffer', 'process']) {
      if (m.references(name)) found.push(`${m.file}：引用了 Node 全局 ${name}`);
    }
  }
  return found;
}

/**
 * Node 侧（bin、lib/node、scripts）只许 import `node:` 内置与仓库内文件。
 * 包没有运行时依赖：一个裸包名在开发机上因为 devDependencies 装着而能跑，到用户那里就是装不上的运行时错误。
 * 只看静态 import 与字面量的 `import('…')`；`createRequire`、`import(变量)` 读不出说明符，不在检查范围。
 * 浏览器侧更严（连 node: 内置也不行），归 browserViolations 管。
 */
export function nonBuiltinImports(modules) {
  const found = [];
  for (const m of modules.values()) {
    const area = areaOf(m.file);
    if (!isProduct(m.file) || area === 'root' || BROWSER_AREAS.includes(area)) continue;
    for (const edge of m.imports) {
      const external = !edge.spec.startsWith('.') && !edge.spec.startsWith('/');
      if (external && !edge.spec.startsWith('node:')) found.push(`${m.file}：import ${edge.spec}`);
    }
  }
  return found;
}

/** 从任何入口都走不到的产品模块。入口：bin/、scripts/、页面 <script>（htmlEntries）与 EXTRA_ENTRIES。 */
export function orphanModules(modules, htmlEntries) {
  const entries = [...modules.keys()].filter((file) => ['bin', 'scripts'].includes(areaOf(file)));
  entries.push(...Object.keys(EXTRA_ENTRIES), ...htmlEntries);
  const reached = reachableFrom(modules, entries);
  return [...modules.keys()].filter((file) => isProduct(file) && areaOf(file) !== 'root' && !reached.has(file));
}

/**
 * 脚本按 id 取的元素必须真在页面里：从一张页面的入口走得到的每个模块，字面量写出来的 id 都得在这张页面的 HTML 里。
 * 页面 { file, entries, ids }：`entries` 是它的 <script> 入口，`ids` 是 HTML 里的 `id="…"`。
 * 改 HTML 里的 id、或改脚本里的 id，另一边不会报任何错——取不到元素时 `$('x')` 是 null，等到那个面板被用到才炸。
 * 跨文档的取法（多玩家页伸进 iframe：`p.window.document.getElementById('x')`）认「任何一张页面有就行」。
 * 不查：带 ${} 的动态 id、选择器里 `#id` 以外的部分（类名、属性）。脚本自己造出来的 id（`el.id = 'x'`、innerHTML 里的 `id="x"`）
 * HTML 里没有，会被当成缺失报出来——现在没有这种写法；真有了，到时再给这条规则加一份登记。
 */
export function unresolvedElementIds(modules, pages) {
  const anyPage = new Set(pages.flatMap((page) => [...page.ids]));
  const found = new Set();
  for (const page of pages) {
    for (const file of reachableFrom(modules, page.entries)) {
      for (const { id, foreign } of modules.get(file)?.elementIds ?? []) {
        if (foreign ? !anyPage.has(id) : !page.ids.has(id)) found.add(foreign ? `${file} → #${id}` : `${file} → #${id}（${page.file}）`);
      }
    }
  }
  return [...found].sort();
}

/**
 * 没有职责说明的产品模块：文件开头（可选的 shebang 之后）必须是一段注释，说清这个文件负责什么——
 * 打开文件的人（包括并行干活的 Agent）先看到它的边界，再看实现。测试、示例工程、仓库根配置不管。
 * 只认「有没有开头注释」，写得好不好是评审的事；放在 import 之后的说明不算。
 */
export function modulesWithoutHeader(modules) {
  return [...modules.values()]
    .filter((m) => isProduct(m.file) && areaOf(m.file) !== 'root' && !m.hasHeader)
    .map((m) => m.file)
    .sort();
}

/** 公开面表里登记了、但模块或导出已经不存在的项。 */
export function missingPublicSurface(modules, surface = PUBLIC_SURFACE) {
  const found = [];
  for (const [file, { names }] of Object.entries(surface)) {
    const m = modules.get(file);
    if (!m) { found.push(`${file}：文件不存在`); continue; }
    for (const name of names) if (!m.exports.includes(name)) found.push(`${file}#${name}`);
  }
  return found;
}

/**
 * 没人用的导出：产品代码里没人 import、本模块内部也不引用、又没登记为公开面。
 * 只被测试 import 不算「有人用」：那是靠测试续命的死代码；本模块自己在用、测试顺手引入的导出则是合理的测试接缝。
 */
export function unusedExports(modules, surface = PUBLIC_SURFACE) {
  const imported = new Map(); // 文件 → 被产品代码 import 的导出名
  const mark = (file, name) => {
    if (!imported.has(file)) imported.set(file, new Set());
    imported.get(file).add(name);
  };
  for (const m of modules.values()) {
    if (!isProduct(m.file)) continue;
    for (const edge of m.imports) {
      if (!edge.target || !modules.has(edge.target)) continue;
      for (const name of edge.names === '*' ? modules.get(edge.target).exports : edge.names) mark(edge.target, name);
    }
  }
  const found = [];
  for (const m of modules.values()) {
    if (!isProduct(m.file) || areaOf(m.file) === 'root') continue;
    for (const name of m.exports) {
      if (imported.get(m.file)?.has(name) || surface[m.file]?.names.includes(name) || m.references(name) > 0) continue;
      found.push(`${m.file}#${name}`);
    }
  }
  return found;
}
