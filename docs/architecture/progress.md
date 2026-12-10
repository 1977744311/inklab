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
