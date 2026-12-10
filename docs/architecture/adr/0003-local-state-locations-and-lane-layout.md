# ADR-0003 本机状态的位置与 lane 的盘上布局各有唯一出处

状态：采纳

## 背景

「引擎与本机清单放在哪、一条 lane 在盘上长什么样」这件事，原来散在多处：

- 安装根 `ROOT` 在 5 个模块里各按 `import.meta.url` 数一遍 `..`；`runtimes.lock.json` 的路径在 serve / fetch-engine / matrix / device-e2e 各拼一次；
- 「`cacheDir` 不许越出缓存根」的检查有两份（serve、fetch-engine），报错措辞不同，且**没有任何测试**；
- 清单的读取 `normalizeRuntimeRegistry(await readRuntimeLock(路径))` 写了 5 遍；
- 文件名 `ink-glue.js` / `engine.wasm` 出现 6 次，其中宿主页面 `lifecycle.js` 拼的 `/runtimes/<id>/…` URL 与盘上布局其实是同一个约定，却没有共同的出处；
- 两个只有一个函数的小模块（`cache-path.mjs`、`runtime-lock-file.mjs`）把这件事切成了碎片。

## 选项

| 方案 | 评价 |
| --- | --- |
| 保持现状，加注释 | 不防回归，下一次新增调用方还会再拼一遍 |
| 都塞进 `fetch-engine.mjs` | 它是 CLI 兼编排，serve / matrix 为了读清单要依赖一个带站点发现与下载的大模块 |
| 都塞进 `runtime-lock.mjs` | 它是浏览器与 Node 共用的纯逻辑，不能碰 `node:fs` |
| **位置 → `paths.mjs`；清单读写与盘上布局 → `engine-store.mjs`；文件名 → `runtime-lock.mjs` 的 `LANE_FILES`（宿主也要用）；再用测试与 ESLint 防回归** | 每件事一个出处，分层方向不变（`lib/node → lib`） |

## 决策

1. 本机状态的位置只在 `lib/node/paths.mjs`：`ROOT`、`RUNTIMES_LOCK_PATH`、`LLM_LOCAL_CONFIG_PATH`、`RUNS_DIR`、`engineCacheDirectory()`。`local-state.test.mjs` 逐一让 git 确认它们被 `.gitignore` 挡住：新增一处本机状态，不改 `.gitignore` 就过不了测试。
2. 清单读写与 lane 的盘上布局只在 `lib/node/engine-store.mjs`：`readRuntimeLock` / `readRuntimeRegistry` / `writeRuntimeLock`（先写临时文件再改名）、`laneRoot`（越界检查）、`laneIsCached`、`verifyLane`、`writeLaneFiles`。`cache-path.mjs` 与 `runtime-lock-file.mjs` 并入后删除。
3. lane 的两个文件名只在 `lib/runtime-lock.mjs` 的 `LANE_FILES`；服务端的盘上布局与宿主页面的 `/runtimes/<id>/<文件>` URL 共用它。
4. ESLint `no-restricted-syntax`（核心规则）禁止在别处写这几个字面量。以后同类的「只许一处定义」约束都加进这一条规则。
5. 引擎缓存根改为用到时才读（原来在 import 时冻结）。进程运行中环境变量不会变，行为等价；单测不必再为「先设环境变量再 import」排顺序。

## 没做的

- 没有把 serve 专属的 `HOST_DIR` / `LIB_DIR` / `SCENARIOS_DIR` 搬进 `paths.mjs`：只有 serve 用，搬了只是增加一次间接。
- `/engine/*`（指向默认 lane 的旧别名路由）仓库内外都没有调用方，但属于对外 HTTP 面，记入 backlog T-050，不在本批处理。

## 后果

- `laneRoot` 的越界检查第一次有了测试。
- `inklab-engine --list` 遇到越界的 `cacheDir` 现在报错，而不是静默去缓存根之外的目录校验文件。
- 新增调用方（例如以后要在别处判断某条 lane 是否已缓存）只能走 `engine-store.mjs`，不会再各写一份。
