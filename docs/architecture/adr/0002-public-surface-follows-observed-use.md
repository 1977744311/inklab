# ADR-0002 公开面以实测的下游使用为准，登记在 PUBLIC_SURFACE

状态：采纳

## 背景

`package.json` 的 `exports` 含 `"./lib/*": "./lib/*"`，等于把整个 `lib/` 变成可 import 的公开面，却没有任何文档说明哪些名字是承诺。仓库自己看不见下游怎么用，清理「没人引用的导出」时就容易误伤。

第一轮分析就吃了这个亏：`createInkLabServer({ appDir })` 的注释写着「旧调用方兼容」，仓库里没有任何调用方，看上去是死兼容层；扫描同级的 `aiui-*` 产品仓库才发现 `aiui-motion`、`aiui-beat-arena` 的脚本真的在这样调用它。

同一次扫描还发现下游经三种方式取用 InkLab：

1. `@aiui/inklab/lib/*` 或 `.cache/inklab/lib/*` 副本里的具名 import（Node 侧脚本与单测）；
2. 场景脚本在浏览器页面里 `import('/host/inklab/state.js')`、`'/host/inklab/recording.js'`、`'/host/lib/lighting.mjs'`——宿主内部模块事实上是公开面；
3. 命令行 `bin/inklab-e2e.mjs` 与 `window.__inklab` 的若干方法（`stages`、`startRecording`、`stopRecording`、`recording`、`driver`、`runScenario`、`press`）。

## 选项

| 方案 | 评价 |
| --- | --- |
| 把 `exports` 收窄成显式列表 | 最干净，但对未知下游是破坏性变更；记为待确认 Q-007 |
| 一律当公开，不清理任何导出 | 零风险，但死代码永远清不掉，也无法用规则阻止新的死导出 |
| **把「有证据的公开面」登记成表，表外的导出才受「必须有人用」规则约束** | 证据驱动；表本身有存在性契约测试，改名/删除会当场变红 |

## 决策

1. 公开面 = `__tests__/support/architecture-rules.mjs` 的 `PUBLIC_SURFACE`（导出）与 `AUTOMATION_SURFACE`（`window.__inklab` 成员）。条目只在有证据时加入：下游真实 import、文档化入口、运行时按名调用（加载器钩子）、构建期生成的 import；每条写明谁在用。
2. 表内的名字有契约测试（`architecture.test.mjs`）：模块或导出消失就失败。要改名或删除，先改表，并在这里记下为什么这样做是安全的。
3. 表外的导出必须被产品代码引用或本模块自己使用；只靠测试续命的导出算死代码，连同只测它的用例一起删。本模块自用、没人 import 的导出（如常量）容忍，不做纯形式的去 `export`。
4. `package.json` 的 `exports` 保持不变。
5. 重新核对下游的做法：在 `~/steven` 下对其余仓库做只读搜索，如
   `rg "@aiui/inklab|inklab/lib|inklab/e2e|'/host/" -g '!node_modules' -g '!inklab*'`，再把新发现登记进表。

## 后果

- 第一批清理删掉了 `toJSON`（shots）、`explainStampDiff`、`teardownSince`（与 `returnBegunSince` 谓词相同）、`compositeLightingCanvas`（`compositePreviewCanvas` 的旧别名）、`scenarioById`（与宿主 `findScenario` 重复）、`ENGINE_ROOT`/`LOCK_PATH`、`serve.walk`、shim 的 `inklabImu` 与四个无人读的合约常量；`nullDeviceLogs` 挪进测试支持。它们在仓库内外都查不到使用方。
- 保留并用测试钉住了 `createInkLabServer({ appDir })`；它的返回值只留 `input`（不再有 `appDir`），`/api/manifest` 不再重复顶层的 `appDir`/`input`，路径只由 `source.path` 给出——宿主与下游脚本都没有读旧字段的地方。
- 浏览器侧公开面（`state`、`stageRecorder`、`compositePreviewCanvas`）在 `PUBLIC_SURFACE` 里只钉住了「导出存在」；`window.__inklab` 的成员（含 `state` 里被读的 `previewMode`、`lighting`）登记在 `AUTOMATION_SURFACE`，由 `automation-surface.test.mjs` 按 AST 读出宿主里实际定义的成员后对账（backlog T-049，B12）。该表同样只收有证据的名字：改名或删除先改表并在这里记下理由。
