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
  'lib/node/scenario-hooks.mjs': '由 device-service 用 module.register() 注册为 Node 加载器钩子',
};

/** 由 Ink 引擎 / 真机运行时（而非浏览器或 Node）提供的模块：允许出现在浏览器侧文件里。 */
export const RUNTIME_PROVIDED = {
  'lib/device-imu/shim.js': ['wx'],
};

/** 允许在仓库内解析不到的 import。 */
export const UNRESOLVED_OK = {
  'lib/device-imu/shim.js -> ./imu-config.js': '注入调试包后，与构建时在同目录生成的 imu-config.js 相邻',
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

/** 从任何入口都走不到的产品模块。入口：bin/、scripts/、页面 <script>（htmlEntries）与 EXTRA_ENTRIES。 */
export function orphanModules(modules, htmlEntries) {
  const entries = [...modules.keys()].filter((file) => ['bin', 'scripts'].includes(areaOf(file)));
  entries.push(...Object.keys(EXTRA_ENTRIES), ...htmlEntries);
  const reached = reachableFrom(modules, entries);
  return [...modules.keys()].filter((file) => isProduct(file) && areaOf(file) !== 'root' && !reached.has(file));
}
