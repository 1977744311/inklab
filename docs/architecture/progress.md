# 架构治理进度

分支：`arch/entropy-reduction`（独立 git worktree）。每批有效改进一个提交；任务池见 [backlog.md](backlog.md)，地图见 [map.md](map.md)，决策见 [adr/](adr/)。

## 目标与原则

假设今天是产品第一天、但已知全部真实需求，向那个理想形态渐进收敛：

1. **Single Source of Truth**：每个规则、定义、配置、状态只有一个权威出处。
2. **Canonical Implementation**：同一语义只留一种标准实现；保留有真实调用方或契约要求的兼容。
3. **Deep Modules**：复杂度封装在内部，接口简单稳定；少浅层转发。
4. **高内聚低耦合**：依赖方向明确，无环，无跨层访问与共享可变状态。
5. **Locality of Change**：改一个业务概念只动一个逻辑位置。
6. **Deletion over Accumulation**：新标准实现必须迁完旧调用方并删掉旧实现，禁止新旧长期并存。
7. **Enforceable Architecture**：已确立的规范转成会失败的测试/Lint。

每轮循环：扫描 → 发现熵 → 看真实调用方 → 多方案比较 → 选总复杂度最低 → 建基线与测试 → 迁完一批 → 删旧实现 → 独立复审 → 验证 → 加防回归约束 → 记录。
Deletion Test：删掉这一层，复杂度是消失还是扩散到调用方？只有真正封装了复杂度的抽象才留。

不做：过度抽象、无收益的目录搬迁、为少几行牺牲可读性、把语义不同的概念合并。
不变量：基线指纹输入（`lib/stamp.mjs`）、录像键归一化（`lib/caps/llm.mjs`、`CASSETTE_VERSION`）、文档里的 CLI 标志与退出码、`window.__inklab` 自动化面、`inklab.device.json` 契约、npm 包内容。

验证口径：每批 `npm test` + `npm run lint` 全绿；改到 `host/`、`lib/caps/`、`lib/driver.mjs`、`lib/node/serve.mjs`、`lib/node/e2e*.mjs` 的批次另跑 `npm run e2e -- fixtures/cap-probe-app --scenario smoke`（`.engine/` 可用时）。

## 基线（起点）

- 提交 `250fa1b`：579 个测试全绿，lint 干净；文件级依赖图无环，运行时零第三方依赖。
- 熵的主要来源：小型基础设施重复（sleep / sha256 / ADB 路径 / walk）、死导出与无人调用的兼容层、URL 参数与命令行解析各写各的、五个大模块混合多个关注点、架构规则只覆盖了浏览器/Node 分层与宿主模块图。

## 轮次记录

### B01 · NUL 字节与源码枚举支持

- 改动：`lib/caps/sensors.mjs` 的 `sessionKey` 把字面 NUL 字节换成转义 `\0`（语义不变，文件恢复为文本）；新增 `__tests__/support/sources.mjs`（目录遍历与注释剥离），`boundaries.test.mjs` 迁过去；新增 `__tests__/architecture.test.mjs` 的「文本源码无 NUL」规则。
- 验证：新规则在旧状态下失败、新状态下通过；`npm test`、`npm run lint` 全绿。

### B02 · AST 模块图与全仓库架构规则

- 新增：`__tests__/support/module-graph.mjs`（espree 解析 AST 的模块图：import/export/动态 import、环检测、可达性）、`support/architecture-rules.mjs`（规则表 + 检查函数）、`module-graph.test.mjs` 与 `architecture-rules.test.mjs`（扫描器与规则的自测）；`architecture.test.mjs` 增加：import 可解析、无环、依赖方向、浏览器侧不碰 Node、无孤儿模块。
- 删除：`boundaries.test.mjs`、`host-modules.test.mjs`——它们各带一份私有正则扫描器，规则被新测试完全覆盖（范围更大：后者只管 `host/inklab/`，现在是全仓库）。
- 依赖：`espree` 声明为 devDependency（ESLint 已经装了它，`package.json`/lock 各一行），见 ADR-0001。
- 验证：基线时上述规则全部成立（无环、分层方向、无孤儿）；对每条规则做了突变验证（注入违规→对应规则变红→还原）；`npm test`、`npm run lint` 全绿。
- 发现：下游产品仓库在浏览器侧直接 `import('/host/inklab/state.js')`、`'/host/inklab/recording.js'`、`'/host/lib/lighting.mjs'`，并经 `@aiui/inklab/lib/*` 使用 `createDriver`/`cassetteKey` 等——这是实测公开面，在 B03 固化（T-048）后才能安全清理死导出。

### B03 · 公开面登记与死导出清理

- 方法修正：用 AST 重算导出使用情况（真死 9、只靠测试续命 8、仅本模块自用 62、测试接缝 123），并**扫描同级 `aiui-*` 产品仓库**取得真实下游使用面。这一步推翻了一个判断：`createInkLabServer({ appDir })` 看似无人调用，实际被 `aiui-motion`、`aiui-beat-arena` 的脚本使用，改为保留并加测试。
- 新增：`PUBLIC_SURFACE`（有证据的公开面，含「谁在用」）及存在性契约测试；规则「每个导出都有人用」（产品 import / 本模块自用 / 登记公开面）及合成图自测；ADR-0002。
- 删除（仓库内外都查不到使用方）：shots `toJSON`、stamp `explainStampDiff`、device-agent `teardownSince`（与 `returnBegunSince` 谓词相同）、lighting `compositeLightingCanvas`（旧别名）、scenarios `scenarioById`（与宿主 `findScenario` 重复）、e2e 对 `extractDevtoolsWsUrl` 的转出口、fetch-engine 的 `ENGINE_ROOT`/`LOCK_PATH`、`serve.walk`、shim 的 `inklabImu`、`contract.mjs` 四个无人读的常量（把其中的知识留作注释）、`parseArgs().appDir`、manifest/返回值里重复的 `appDir`/`input`、宿主 `info.appDir` 回退与 `state.inputScope` 分支；`nullDeviceLogs` 挪到 `__tests__/support/`。被删函数的用例改为直接断言真实行为，没有丢覆盖。
- 顺带修了 B01/B02 留下的缺陷：NUL 字节测试按工作区扫描，却漏了 `e2e/report/`，跑过 e2e 的机器上会读到 `smoke.mp4` 而失败（干净 clone 上却是绿的）；模块图扫描器另有一份不一样的跳过表。现在「本机状态」只有一份定义 `isLocalState`（`__tests__/support/sources.mjs`），两处共用，并由 `local-state.test.mjs` 与 `.gitignore` 对账。
- 验证：`npm test` 601 通过、`npm run lint` 干净、`npm run e2e -- fixtures/cap-probe-app --scenario smoke` 通过；新规则做了变异验证（加一个无人用的导出、把公开面里的 `createDriver` 改名，两条规则都按预期变红）。

### B04 · 本机状态位置与 lane 盘上布局的唯一出处（ADR-0003）

- 新增 `lib/node/paths.mjs`（`ROOT`、`RUNTIMES_LOCK_PATH`、`LLM_LOCAL_CONFIG_PATH`、`RUNS_DIR`、`engineCacheDirectory`）与 `lib/node/engine-store.mjs`（清单读写、`laneRoot`、`laneIsCached`、`verifyLane`、`writeLaneFiles`）；lane 文件名收进 `runtime-lock.mjs` 的 `LANE_FILES`，宿主 `lifecycle.js` 取引擎的 URL 也用它。
- 迁移并删除旧实现：serve、fetch-engine、npm-engine、matrix、device-e2e、engine-update 全部改走新模块；`cache-path.mjs`、`runtime-lock-file.mjs` 并入后删除；fetch-engine 里的 `verifyCachedRuntime`、`writeLock`、两份内联的 glue/wasm 写盘与 serve 里的 cacheDir 越界检查各只剩一份。`lib/node` 里 `ROOT` 的推算由 5 处降为 1 处（`scripts/install-cli.mjs` 属于不依赖仓库内模块的独立层，保留自己的）。
- 防回归：`engine-store.test.mjs`（`laneRoot` 越界检查此前无测试）；`local-state.test.mjs` 让 git 核对 `paths.mjs` 的每处本机状态都被忽略；ESLint 禁止别处写 `runtimes.lock.json` / `llm.local.json` / lane 文件名字面量（含模板字符串里的 URL 尾巴）。三条都做过变异验证。
- 验证：`npm test` 607 通过、`npm run lint` 干净、`npm run e2e -- fixtures/cap-probe-app --scenario smoke` 通过、`inklab-engine --list/--check` 正常。
