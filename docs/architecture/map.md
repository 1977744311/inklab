# 架构地图

现状快照，随治理批次更新；每一节末尾的 `→ T-xxx` 指向 [backlog.md](backlog.md) 里对应的待办。
依赖图由仓库脚本扫描得出（静态 `import` + 动态 `import()` + 浏览器 `/host/…` 路径映射）：文件级**无环**，运行时**零第三方依赖**。

## 1. 产品与形态

InkLab 是 Rokid AIUI/Ink 应用的本地工作台与确定性测试框架：浏览器里跑同一份 `ink_web`（WASM）引擎，把眼镜的硬件与系统能力换成可控模拟器（`lib/caps/*`），用键盘事件驱动应用（`lib/driver.mjs`），用截图基线与 LLM 录像做回归；另可经 ADB 操作真机。没有后端、没有数据库、没有构建步骤。

## 2. 分层与依赖方向

```mermaid
flowchart TB
  bin["bin/* — 命令行薄壳（5 个）"] --> node["lib/node/* — Node 侧：服务 / e2e / 引擎 / 真机"]
  node --> lib["lib/*（非 node）— 浏览器与 Node 共用纯逻辑"]
  lib --> caps["lib/caps/* — 能力模拟器（叶子层）"]
  host["host/* — 浏览器工作台（静态 ES 模块）"] --> lib
  host --> caps
  host --> scenarios["scenarios/* — 内置场景（浏览器侧）"]
  scripts["scripts/* — 独立脚本（install-cli）"]
```

```text
bin/*            命令行薄壳（5 个）                       → 只依赖 lib/node/*
lib/node/*       只在 Node 里跑：服务、e2e、引擎获取、真机   → lib/（非 node）与 lib/node/*
lib/ (非 node)   浏览器与 Node 共用的纯逻辑：caps、驱动、基线 → 只依赖 lib/（非 node）
lib/caps/*       能力模拟器                                → 只依赖 lib/caps/*（叶子层）
host/*           浏览器工作台（静态 ES 模块）                → lib/（非 node）、host/*、scenarios/*
scenarios/*      内置场景（浏览器侧）                       → 只依赖 scenarios/*
scripts/*        独立脚本（install-cli）                    → 无仓库内依赖
```

以上方向在基线时**全部成立**（用依赖图核对过），自 B02 起由 `__tests__/architecture.test.mjs` 固化：依赖方向、无环、无悬空 import、无孤儿模块、浏览器侧不碰 Node。规则表在 `__tests__/support/architecture-rules.mjs`。

## 3. 入口（非 `import` 边到达的模块）

| 入口 | 到达方式 |
| --- | --- |
| `bin/*.mjs` | `package.json` 的 `bin` |
| `host/index.html` → `host/entry.js` → `host/inklab.js` → `host/inklab/*.js` | 页面 `<script type="module">` |
| `host/players.html` → `host/players.js`；`host/device.html` → `host/device.js` | 同上 |
| `lib/device-imu/shim.js` | `imu-build.mjs` 当文本读入，注入调试包（不是模块依赖） |
| `lib/node/scenario-hooks.mjs` | `device-scenarios.mjs` 用 `module.register()` 注册的加载器钩子（`initialize`/`resolve` 由 Node 按名调用） |
| `lib/node/device-ocr.swift` | `device-ocr.mjs` 的 `createVisionOcr` 现场编译 |

## 4. 领域与权威实现

| 领域 | 模块 | 权威点 |
| --- | --- | --- |
| 能力模拟 | `lib/caps/*`、`lib/driver.mjs`、`lib/imu-trace.mjs`、`lib/head-pose.mjs`、`lib/sensor-trace.mjs` | 引擎方法/事件表、传感器名表 `SENSOR_NAMES` 与重力常量 `GRAVITY` 在 `caps/contract.mjs`；轨迹文件格式与「名字#段落」引用的解析（`parseTraceRef`）在 `imu-trace.mjs`；输入校验与按键时序在 `driver.mjs`；能力里收字节（照片、蓝牙特征值）的统一入口 `copyBytes` 在 `caps/bytes.mjs` |
| 截图基线与证据 | `lib/shots.mjs`、`lib/stamp.mjs`、`lib/evidence.mjs`、`lib/frame-hash.mjs`、`lib/lighting.mjs`、`lib/recording.mjs` | 指纹输入只在 `stamp.mjs`（兼容面）；像素比对与基线仓库在 `shots.mjs` |
| 工程来源 | `lib/bundle.mjs`、`lib/aix.mjs`、`lib/node/project-source.mjs` | 哪些文件进引擎包：`bundle.mjs`；路径是不是 `.aix` 发布包的判断 `isAixPath()` 在 `aix.mjs`（真机打包、推送、保存即推送、`inklab-device`、工程源与 e2e 的输入共用，ESLint 守着） |
| 工作台服务 | `lib/node/serve.mjs`、`serve-static.mjs`、`serve-llm.mjs`、`serve-watch.mjs`、`app-config.mjs`、`lib/multiplayer.mjs`、`lib/page-params.mjs`、`lib/node/loopback.mjs`、`lib/node/reply.mjs` | 装配、入口校验（Host/跨站）、manifest 在 `serve.mjs`；Host 头是不是回环名只在 `loopback.mjs`（serve 的入口校验、真机 HTTP 面、IMU 实时通道 upgrade 共用，ESLint 守着）；文件路由表与路径安全在 `serve-static.mjs`；LLM 配置与转发在 `serve-llm.mjs`；热重载（攒批、忽略表、推给页面）在 `serve-watch.mjs`；一次性的文本 / JSON 回复（`sendText`、`sendJson`）、入口校验的 403（`deny`）与事件流（SSE）的响应头、消息帧、心跳注释只在 `reply.mjs`（serve、serve-static、serve-llm、真机 HTTP 面与三个事件流端点共用，ESLint 守着 `content-type` 响应头；文件按扩展名定类型、LLM 转发透传上游响应头、真机素材按登记的类型，这三种自带类型的回复不走它）；`inklab.config.json` 校验在 `app-config.mjs`；页面 URL 参数总表与转发名单在 `page-params.mjs`；多玩家的 URL 协议（`playerUrl` 写、`seatCountFromSearch` 读、`playerCount` 校验）在 `multiplayer.mjs` |
| e2e 跑测 | `lib/node/e2e.mjs`、`e2e-llm.mjs`、`e2e-evidence.mjs`、`e2e-browser.mjs`、`matrix.mjs`、`cli-meta.mjs` | 命令行入口、页面 URL、跑测编排与报告 `last-run.json` 的形状在 `e2e.mjs`（matrix 读它）；场景声明的 LLM 模式如何变成这一场的配置、`--llm record` 的录像带归桶/钉模型/落盘（版本号取 `CASSETTE_VERSION`）在 `e2e-llm.mjs`；网络账面摘要、单场景结论、截图与录屏落盘在 `e2e-evidence.mjs`；用法文本在 `cli-meta.mjs`；命令行校验用的取值域各只有一份（用法串里手写的清单由 `cli-meta.test.mjs` 对账）：`--llm` 的 `LLM_MODES`（`caps/llm.mjs`，宿主 `?llm=` 同用）、`--preview`/`--lighting` 的 `PREVIEW_MODES`/`LIGHTING_PROFILES`（`lighting.mjs`）、`--imu` 的 `IMU_MODES`（`imu-build.mjs`）；matrix 交给 e2e 子进程的命令行在 `matrix.mjs` 的 `e2eChildArgs` |
| 引擎管理 | `lib/runtime-lock.mjs`、`lib/node/{paths,engine-store,engine-discovery,engine-update,engine-version,fetch-engine,npm-engine,download}.mjs` | lane 归一化/通道别名/版本比较与 lane 文件名（`LANE_FILES`）在 `runtime-lock.mjs`；本机状态的位置在 `paths.mjs`；清单读写与 lane 的盘上布局在 `engine-store.mjs`；清单只由 `fetch-engine.mjs` 写 |
| 真机（ADB） | `lib/node/device-*.mjs`、`ws-lite.mjs`、`imu-build.mjs`、`scenario-hooks.mjs`、`lib/device-imu/shim.js`；宿主 `host/device*.js`、`host/head-pad.js` | adb 可执行文件、`adb shell`、设备枚举、「只连着一副眼镜时选谁」与设备序列号的文法 `isAdbSerial()`（`select` 与投屏 `start` 共用，ESLint 守着；`isNetworkSerial` 判断的是「是不是无线的 host:port」，另一个问题）在 `adb.mjs`；无线重连与「现在能用的设备」`readyDevices` 在 `device-wifi.mjs`；`/api/device/*` 的 HTTP 面（入口校验、令牌、路由表、录像上传收件，JSON 回复用 `reply.mjs` 的 `sendJson`）在 `device-http.mjs`；场景装载与对照页在 `device-scenarios.mjs`；OCR 在 `device-ocr.mjs`；会话编排与带 `statusCode` 的 `requestError` 在 `device-service.mjs`；手势与按键表、Android 键码（`keyeventArgs()` / `keyeventCommand()`，别处不手写 `input keyevent`，ESLint 守着）在 `device-input.mjs`；锁在 `device-lock.mjs`；调试包 agentId 的文法 `AGENT_ID_RE`（生成调试包与读 `inklab.config.json` 共用，ESLint 守着）在 `device-agent.mjs`；AIUI 运行时日志里事件字段的文法 `parseAiuiEvent`（日志面板摘要与打开核验共用）在 `device-logs.mjs`；投屏（`device-mirror.mjs`）与日志（`device-logs.mjs`）向页面推事件流的写法用 `lib/node/reply.mjs` |
| 设计令牌（宿主样式） | `host/theme.css`、`host/{simulator,device,workbench-modes,players}.css`、`host/theme-init.js` | 颜色只在 `theme.css` 定义：浅色/深色两套令牌，外加三个与主题无关的 `--screen-*`（被模拟的眼镜屏幕的黑底、屏上文字色、阴影）；其它样式表只引用变量，拼错的变量名也会被查出（`design-tokens.test.mjs`）。唯一的例外是 Q-001：`players.html` 不加载 `theme.css`，`players.css` 的暗色调色板与 `workbench-modes.css` 的回退色按文件登记个数、只许减不许增 |
| 摘要与等待（Node） | `lib/node/hash.mjs` | 单次 sha256/md5 十六进制摘要（`sha256Hex`/`md5Hex`）只在 `hash.mjs`，ESLint 守着；增量哈希（`project-source.snapshotHash`）与按清单声明的算法校验完整性（`npm-engine`）不在此列。Node 侧的等待一律用 `node:timers/promises` 的 `setTimeout` |
| 浏览器工作台 | `host/inklab/*.js`（模拟器页）、`host/players.js`、`host/device.js` | 全局状态唯一出处 `host/inklab/state.js`；自动化面 `window.__inklab` 装配在 `host/inklab.js` |

## 5. 配置与环境变量清单

| 来源 | 读取点 | 备注 |
| --- | --- | --- |
| `<app>/inklab.config.json` | `lib/node/app-config.mjs`（经 `/api/manifest` 下发给宿主） | `allowExternal`、`runtime`、`sensorProfile`、`device{}`（其中 `device.agentId` 的文法用 `device-agent.mjs` 的 `AGENT_ID_RE`） |
| `<app>/inklab.device.json` | `lib/node/device-service.mjs` | 真机控制脚本契约（兼容面） |
| `llm.local.json`（仓库根，git 忽略） | `paths.mjs` 的 `LLM_LOCAL_CONFIG_PATH`；读取只在 `serve-llm.mjs` | 环境变量优先 |
| `runtimes.lock.json`（仓库根，git 忽略） | 路径 `paths.mjs` 的 `RUNTIMES_LOCK_PATH`；读写 `engine-store.mjs`（写只有 `fetch-engine.mjs`） | |
| `.engine/`（`INKLAB_ENGINE_DIR` 可改） | `paths.mjs` 的 `engineCacheDirectory()`；lane 目录与文件名 `engine-store.mjs`、`LANE_FILES` | 宿主按 `/runtimes/<id>/<LANE_FILES 的名字>` 取 |
| `INKLAB_RUNTIME`、`INKLAB_APP_ID` | `serve.mjs` | |
| `INKLAB_LLM_{ENDPOINT,MODEL,API_KEY}` | 名字只在 `lib/caps/llm.mjs` 定义（`ENDPOINT_ENV`、`MODEL_ENV`、`API_KEY_ENV`，ESLint 守着）；`serve-llm.mjs` 读 `process.env`，能力模块读 `opts.env` | |
| `INKLAB_LLM_API_KEY_FILE` | `serve-llm.mjs`（唯一读取点） | 只有宿主转发读密钥文件，能力模块不认它 |
| `INKLAB_CHROME` | `e2e-browser.mjs` | |
| `INKLAB_NO_UPDATE`、`INKLAB_UPDATE`、`INKLAB_NPM_REGISTRY` | `engine-update.mjs`（`INKLAB_NO_UPDATE` 的名字是它导出的 `NO_UPDATE_ENV`，ESLint 守着）、`npm-engine.mjs`；`matrix.mjs` 的 `e2eChildEnv()` 用 `NO_UPDATE_ENV` 让子进程不再查 | |
| `ADB` | `adb.mjs` 的 `adbBinary()`（唯一读取点，ESLint 守着） | 每次调用现读，不在导入时定死 |
| `FFMPEG`、`AIUI` | 各只有一处：`device-mirror.mjs`、`device-agent.mjs` | |
| `XDG_CACHE_HOME`、`AIUI_BIN_DIR` | `device-wifi.mjs`、`install-cli.mjs` | |

## 6. 工作台页面的 URL 参数

总表与「切换工作台模式时是否带过去」只在 `lib/page-params.mjs` 的 `PAGE_PARAMS`（20 个：`camera`、`bluetooth`、`llm`、`cassette`、`llm-model`、`netguard`、`probe`、`widget`、`preview`、`lighting`、`runtime(s)`、`players`、`player`、`player-count`、`embedded`、`hybrid-seat`、`simulator`、`clear-cache`、`e2e-doc`）。
各参数的读取与规范化留在懂这个值的模块里（`camera-mode`、`bluetooth-mode`、`runtime-lock`、`caps/llm`、`multiplayer`、宿主 `project.js` 等）；`e2e.buildPageUrl`、`playerUrl` 负责写。`page-params.test.mjs` 扫描产品代码对 URLSearchParams 的读写，与登记表逐项一致。

## 7. 状态所有权（宿主）

`host/inklab/state.js` 导出一个全局可变 `state`，18 个模块 import，且就是 `window.__inklab`。字段与主要写入方：

| 写入方 | 字段 |
| --- | --- |
| `lifecycle.js`（装载/销毁） | `mod`、`view`、`caps`、`driver`、`mods`、`stages`、`runtimeSelection`、`runtimeErrors`、`scenarios`、`llm`、`cameraMode`、`bluetoothMode`、`bluetooth*`、`ready`、`bootError` |
| `stage.js` | `previewMode`、`lighting`、`stages` 外壳 DOM |
| `prefs.js` | `theme`、`controlGroup`、`hintsVisible`、`inspectorCollapsed`（并写 localStorage） |
| `project.js` | `lastLoad`、`info`、`llmOverride`/`llmOpts` |
| `scenarios.js` | `lastScenario`、`scenarioRunning` |
| `recording.js` / `input.js` | `recordings`、`recording`、`shots` |
| `inklab.js`（装配） | `allowExternal`、`players` 与全部自动化方法 |

已知卫生问题：内部字段随 `window.__inklab` 泄漏（→ Q-005）。

浏览器存储里谁写什么（B19 核对；`host/entry.js` 在加载 `inklab.js` 之前用 `installPlayerStorage` 把模拟器页的 `localStorage`/`sessionStorage` 换成按「应用 + 座位」加前缀的隔离视图，原始存储的句柄留在 `state.playerStorage.hostLocalStorage`）：

| 存储 | 键 | 写入方 → 读取方 |
| --- | --- | --- |
| 原始 `localStorage` | `inklab.theme`（`THEME_STORAGE_KEY`，`lib/ui-preferences.mjs`） | `prefs.js`（经 `hostLocalStorage`）、`device.js` → 首帧脚本 `theme-init.js`（只能写字面量，`ui-preferences.test.mjs` 对账）、两页 |
| 原始 `localStorage` | `inklab.device.sections` | `device.js` → `device.js` |
| 应用隔离视图（`<namespace>-<seat>:` 前缀） | `inklab.controls`、`inklab.hints`、`inklab.inspectorCollapsed` | `prefs.js` → `prefs.js`（偏好落在应用命名空间里，→ Q-009） |
| 应用隔离的 `sessionStorage` | `inklab.allowExternal` | `inklab.js` → `state.js` |

## 8. 大模块（混多个关注点）

| 文件 | 行数（约） | 关注点 |
| --- | --- | --- |
| `lib/node/device-service.mjs` | 570 | 会话/锁；推包；命令；截图与 PNG；录像落盘；场景运行；IMU WebSocket（HTTP 面、OCR、场景装载已拆出；余下共享同一份会话状态，见 D-005） |
| `lib/node/fetch-engine.mjs` | 440 | CLI；站点/npm 发现；下载同步；清单写入；列表输出（同一条流水线，已评估不拆，见 D-013） |

控制台（B20 起）：`host/inklab/console.js` 的 `wireConsole()` 装配较小的块（外观、引擎通道、入口与预览、输入、截图与录屏、场景、Inspector 与证据、ASR、网络、电池、焦点与播报），相机、蓝牙、传感器各是一个面板模块——`console-camera.js`、`console-bluetooth.js`、`console-sensors.js`，各导出一个 `wire<面板>Panel()`；它们与 `console.js` 共用的动作外壳（取能力、统一报错、动完刷新）是 `console-kit.js` 的 `guard`/`guardStages`。新增一个能力面板 = 新增一个 `console-<能力>.js`，在 `wireConsole()` 里加一行调用。`stage.js` 的 `bootStage` 与 `device.js` 评估后不拆（D-016）。

## 9. 现有的机器约束

两端各写一遍的名字用哪种守法（一处定义 + ESLint、契约测试、还是原样留着），按 ADR-0004 的四问判；下表里的契约测试与 `eslint.config.mjs` 的 `no-restricted-syntax` 是它的落点。

| 测试 | 固化的规则 |
| --- | --- |
| `architecture.test.mjs` | 文本源码无 NUL；每个 import 可解析、每个命名导入都对得上目标模块的导出（缺一个名字，浏览器里整页装不起来）；全仓库无环；依赖方向（`LAYERS`）；浏览器侧不碰 Node 内置/包名/`Buffer`/`process`；Node 侧只 import `node:` 内置与仓库内文件（零运行时依赖）；每个产品模块可从入口到达；宿主脚本按 id 取的元素必须在加载它的页面 HTML 里（跨文档取法认任何一张页面）；每个产品模块以一段职责说明开头（shebang 之后的第一段内容是注释） |
| `architecture-rules.test.mjs`、`module-graph.test.mjs` | 上面规则与 AST 扫描器本身的自测（合成小图） |
| `local-state.test.mjs`、`package.test.mjs` | 本机状态不入库、不进 npm 包；`paths.mjs` 里定义的每一处本机状态都被 `.gitignore` 挡住；`package.json` 不声明任何依赖字段；`npm test` 带单用例超时（被测代码回归时等不到的 promise 变红，不会让整次测试挂着） |
| `compat-golden.test.mjs` | 兼容面的具体输出值：LLM 录像键（各类易变片段、图片、工具排序、`stream`、非 JSON 请求）与 `hash16`、`CASSETTE_VERSION`；基线指纹的 `hashFile`/`bundleHash`/`createSourceStamp`（含补零、中文、各分量与展示位数）。改任何一个都会让用户已有的录像带/基线失效 |
| `automation-surface.test.mjs` | `window.__inklab` 的成员取自 `state`、`Object.assign(state, …)`、多玩家 `facade` 三处字面量；登记的下游成员（`AUTOMATION_SURFACE`）单玩家页必须有；facade 独有的成员固定为三个；文档、宿主注释、e2e 驱动、示例场景里写到的成员必须存在 |
| `readme-parity.test.mjs` | 两份 README 的章节层级、`--旗标`、命令名、环境变量、引用的仓库路径一致 |
| `engine-store.test.mjs` | 清单读写、lane 目录不得越出缓存根、lane 文件缺失/哈希不符的报告 |
| `device-http.test.mjs`、`device-service.test.mjs` | 真机 HTTP 面：入口校验（Host/Origin/cross-site）、令牌、路由表只转认得的字段、请求体上限、错误码映射、录像上传限长限时 |
| `device-api-contract.test.mjs` | 真机页面（`host/device.js`、`host/device-mirror.js`）与服务端路由表（`device-http.mjs`）两端对账：页面里字面量写出的 `/api/device/*` 调用服务端都认得、方法一致；页面发的 `x-inklab-*` 头服务端都读。抽取器是 `support/module-graph.mjs` 的 `deviceCallRoutes`、`deviceHandledRoutes`、`stringLiterals`，带下限断言防失明；服务端有而页面不调的路由不查（T-071） |
| `imu-shim-contract.test.mjs` | 设备端 IMU 替身（`lib/device-imu/shim.js`）与服务端的协议对账：用真的打包函数暂存调试包，把替身装进本进程（只有引擎传感器类、`WebSocket`、`wx` 是假的），与真的日志解析、录制收集、轨迹烘焙、`attachLive`/`sendLive` 对话——录制行、回放、实时通道里各条消息（服务端发 `play`/`load`/`pose`/`clear`/`error`/`clearError`/`exit`，设备报 `hello`/`session`/`state`/`ended`/`error`/`exit`）、旧版本实例退出。重连、`live-unavailable`、录制行对半分、`speed`/`loop` 节拍不钉（D-034） |
| `device-ocr.test.mjs`、`device-scenarios.test.mjs` | OCR 编译一次与失败降级；真机场景 JSON 校验、模拟器场景装载边界、对照页配对/转义 |
| `e2e.test.mjs`、`matrix.test.mjs`、`cli-meta.test.mjs`、`caps-llm.test.mjs` | 命令行取值域取自权威列表（越界时报出全部合法值）；matrix 交给 e2e 子进程的命令行被 `parseE2eArgs` 原样认得、交给它的环境让 `shouldCheck` 判「不查」；用法串里列出的取值与权威列表一致 |
| `e2e-llm.test.mjs`、`e2e-evidence.test.mjs` | 场景声明与整轮缺省/命令行的合并（命令行 `--llm` 恒赢）、录像键钉到声明的假模型名、`--llm record` 录像带的归桶（同请求后录的盖先录的、`--save-cassette` 顶掉目标）与落盘（版本号取 `CASSETTE_VERSION`、空桶不落、发布包不能写）；场景结论、网络账面（只看 fetch 层、被丢过的账要标出来）、截图落盘与 CDP 分片取图 |
| `design-tokens.test.mjs` | `theme.css` 之外的样式表没有颜色字面量（`#hex`、`rgb()`/`hsl()` 等函数、颜色名；`players.css`/`workbench-modes.css` 按 Q-001 登记个数）；每个 `var(--x)` 都有人声明（样式表里，或脚本 `style.setProperty`）；两个扫描器各有自测 |
| `fake-clock.test.mjs` | 测试共用假钟（`support/fake-clock.mjs`）的口径：同刻按登记先后、时间不倒退、负/脏延迟按 0、`tick` 同步 / `advance` 每只之后排空 await 链、`fireNext(lateBy)`、零间隔自我重排时报错而不是死循环；`__tests__` 里没有第二份手写计时器轮（按 `at/due: 时间变量 + 延迟` 的特征扫描，启发式） |
| `host-markup.test.mjs` | 页面里手写的下拉候选项（预览模式、光照、相机、蓝牙、IMU 模式）与代码里的权威列表一一对应、顺序一致；两处传感器下拉列出全部传感器名、不多不少 |
| `page-params.test.mjs`、`multiplayer.test.mjs` | 代码里读写的每个 URL 参数都登记在 `PAGE_PARAMS`、登记的每个都有人用；切换工作台模式带过去的名单与顺序；座位总数 `seatCountFromSearch` 与写入它的 `playerUrl` 往返一致；`installPlayerStorage` 之后应用看到隔离视图、宿主仍握着原始存储的句柄 |
| `ui-preferences.test.mjs` | 主题存储键 `THEME_STORAGE_KEY` 只在 `ui-preferences.mjs` 定义（`host`/`lib`/`scenarios` 里字面量只许再出现在首帧脚本 `theme-init.js`，且读的是同一个键）；模拟器页里只有主题键路由到原始存储、其余偏好仍走隔离视图（Q-009） |
| `loopback.test.mjs`、`device-http.test.mjs`、`device-imu.test.mjs`、`serve-security.test.mjs` | 哪些 Host 算本机只有一个答案：`support/loopback-hosts.mjs` 的样本同时喂给 `isLoopbackHost`、真机 HTTP 面、IMU 实时通道 upgrade 与整个服务的入口校验 |
| `reply.test.mjs` | 回复的写法：文本回复（状态码、纯文本头、额外的头排在 content-type 之后）、JSON 回复（缺省 200、不缓存、按 JSON 序列化）、`deny` 的 403；事件流的响应头（200、三个固定头、额外的头排在后面）、命名与默认事件的帧、值里的换行被转义、注释帧。各端点的回复内容在真服务上钉：`serve-security.test.mjs`（每一处文本回复的状态码、类型、响应体；LLM 转发答不了的 503/502 与 CORS 头；响应头已发出后出错只收尾）、`device-http.test.mjs`（JSON 回复与各类错误的头）；三个事件流端点的订阅行为（头、hello、回放、心跳、断线摘除、背压丢帧）各在 `serve-watch.test.mjs`、`device-mirror.test.mjs`、`device-real.test.mjs` 里 |
| `hash.test.mjs` | `sha256Hex`/`md5Hex` 的算法与编码（公开标准向量）；锁目录名与浏览器存储命名空间的派生各由 `device-lock.test.mjs`、`serve-manifest.test.mjs` 独立钉住 |
| `adb.test.mjs`、`device-wifi.test.mjs` | adb 传输：可执行文件解析（环境变量现读）、列设备/截屏/shell 的 argv、单设备选择、无线重连并入「能用的设备」 |
| `serve-{manifest,llm,watch,security,runtimes}.test.mjs`（共用 `support/serve-sandbox.mjs`） | serve 层的行为：manifest 字段与路由表、LLM 配置到转发、热重载接线、入口校验、默认运行时选择；页面入口的玩家数不合法回 400 并带原因（不是兜底的 500） |
| ESLint `no-restricted-syntax`（`eslint.config.mjs`） | `runtimes.lock.json`、`llm.local.json`、lane 文件名的字面量，adb 可执行文件（`'adb'`/`'ADB'` 字面量与 `.ADB` 读取），`createHash('sha256'\|'md5')`（含 `crypto.createHash(...)` 成员调用），含 `localhost` 的正则字面量（Host 头判断），文本 / JSON / 事件流的 `content-type` 响应头（`content-type` 键，不分大小写，配 `text/event-stream`、`text/plain` 开头或 `application/json; charset` 开头的值），手写的 `input keyevent` 命令（含内嵌在脚本字符串里的）与相邻的 `'input', 'keyevent'` argv，以及设备序列号的文法正则（含 `0-9._:-` 字符类的正则字面量）以 `^develop` 开头的 agentId 正则字面量与 `.aix` 后缀的判断（精确的 `/\.aix$/` 正则字面量、与 `'.aix'` 的比较、`.endsWith('.aix')`，后两者不分大小写），只许出现在定义它们的模块（`AGENT_ID_RE` 的定义行用行级豁免）（新增这类约束加在同一条规则里） |

仍由 ESLint 兜底的另一半：浏览器侧文件不给 Node 全局（`no-undef` 抓 `process`/`Buffer`，见 `eslint.config.mjs`）。

## 10. 对外公开面（下游实测）

仓库之外的代码取用 InkLab 的方式（2026-12 对同级 `aiui-*` 产品仓库的只读扫描）：

| 方式 | 取用内容 |
| --- | --- |
| Node 侧 `import`（`@aiui/inklab/lib/*`、`.cache/inklab/lib/*`） | `createDriver`、`cassetteKey`/`normalizeRequestBody`、`createBluetoothSimulator`、`createMediaCapabilities`、aix/bundle 工具、`createInkLabServer`（含旧参数名 `appDir`）、`buildPageUrl`、`createCdp`/`launchChrome`/`waitForHostReady`/`evalInPage` |
| 浏览器页面里的 `import('/host/…')`（场景脚本） | `host/inklab/state.js` 的 `state`（读 `previewMode`、`lighting`）、`host/inklab/recording.js` 的 `stageRecorder`、`host/lib/lighting.mjs` 的 `compositePreviewCanvas` |
| `window.__inklab` | `stages`、`startRecording`、`stopRecording`、`recording`、`driver`、`runScenario`、`press` |
| 命令行 | `bin/inklab-e2e.mjs`（`--runtime`、`--scenario`、`--report-dir`、`--no-video`、`--scenario-timeout`） |

单一登记处是 `__tests__/support/architecture-rules.mjs` 的 `PUBLIC_SURFACE`（导出）与 `AUTOMATION_SURFACE`（`window.__inklab` 成员，由 `automation-surface.test.mjs` 对账；决策见 ADR-0002）；`package.json` 的 `./lib/*` 通配出口让整个 `lib/` 事实上可被 import，是否收窄见 Q-007。
