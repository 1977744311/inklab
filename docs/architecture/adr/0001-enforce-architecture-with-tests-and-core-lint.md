# ADR-0001 架构规则用 node:test 与 ESLint 核心规则固化，解析靠 ESLint 同款的 espree

状态：采纳

## 背景

仓库的卖点之一是「零运行时依赖、无构建步骤」，开发依赖只有 `eslint`、`@eslint/js`、`globals`。治理需要把已确立的规则变成会失败的检查，否则下一个并行开发的 Agent 会悄悄把已删掉的重复实现写回来。

## 选项

| 方案 | 代价 |
| --- | --- |
| dependency-cruiser / madge | 新增开发依赖与一套规则 DSL；规则与测试分处两处 |
| TypeScript `checkJs` | 新增依赖，且需要给整个代码库补类型注解，改动面远大于目标 |
| `eslint-plugin-import` 等插件 | 新增依赖；浏览器绝对路径（`/host/lib/…`）要额外配置解析 |
| 自写正则扫描器 | 试过：测试里嵌入的源码字符串、`imu-build` 生成代码的模板会被误认成真实依赖边，12 个文件对不上 AST |
| **`node:test` 架构测试 + espree 读 AST + ESLint 核心规则** | espree 已经是 ESLint 的依赖，只需在 `devDependencies` 里声明它（`package.json`/lock 各一行）；解析器与 lint 用的完全一致 |

## 决策

1. 依赖方向、无环、可达性、导出引用方、仓库卫生这类**全局结构规则**写成 `__tests__/*.test.mjs`，共用 `__tests__/support/` 里的 AST 模块图扫描器；`boundaries`、`host-modules` 两个各带私有扫描器的旧测试并入同一套，不留两份。
2. 规则表与检查函数放在 `support/architecture-rules.mjs`，并用合成的小模块图自测：规则悄悄失效时会有测试变红。
3. 「同一件事只许一种写法」这类**局部写法规则**用 ESLint 核心的 `no-restricted-syntax` / `no-restricted-imports` 表达，错误信息直接指向权威实现。
4. 运行时依赖保持为零。开发依赖只允许加「已被现有工具链安装、且显著提升规则可靠性」的包（`espree`），不引入新的依赖树。

## 后果

- 规则与代码同仓同测，`npm test` / `npm run lint` 即全部门禁，CI 无需改动。
- 扫描器只认静态字符串路径；运行时拼接的 `import()` 视为外部，需要时在规则表里登记。
- 新规则必须先在旧状态下失败、再在新状态下通过，才算有效（突变验证）。
