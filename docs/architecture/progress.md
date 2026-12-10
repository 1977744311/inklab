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

验证口径：每批 `npm test` + `npm run lint` 全绿；改到 `host/`、`lib/caps/`、`lib/driver.mjs`、`lib/node/serve*.mjs`、`lib/node/e2e*.mjs` 的批次另跑 `npm run e2e -- fixtures/cap-probe-app --scenario smoke`（`.engine/` 可用时）。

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

### B05 · 「名字 → lane」只有一套认法（T-015）

- `lib/runtime-lock.mjs` 新增 `resolveRuntimeNames`（一串 lane id / 通道名 → 保序去重的 `ids` 与 `missing`）与 `manifestRuntimeRegistry`（`/api/manifest` 的运行时信息 → 只含本机可用 lane 的注册表）；`resolveRuntimeId` 加上「通道名指向的 lane 必须在 `runtimes` 里」的校验（原来 `selectRuntimeIds` 与 e2e 各自带着这个校验，`resolveRuntimeId` 没有）。
- 迁移并删除旧实现：`selectRuntimeIds`（宿主 URL 入口）、e2e `resolveRequestedRuntimes`、matrix `--runtime` 保留各自入口语义（URL 参数 + 默认 lane、e2e 默认 lane + 报错口径、matrix 整份清单），但原先各写一遍的「id 或通道名 → id、去重、认不出的单列」「从 manifest 滤可用 lane」已收敛到这两个函数；删除宿主 `stage.js` 的 `runtimeRegistryOf` 与 `selectedRuntimeRows`、e2e `runtimeLocks` 里手写的「滤 available」。
- 防回归：`runtime-lock.test.mjs` 新增三条（通道名目标不在 runtimes、名字串解析的顺序/去重/空白/数组、manifest 注册表）；e2e 端到端核对过 `--runtime latest,daily`（折叠成一条）与 `--runtime nope,studio`（只报 `nope`）。
- 验证：`npm test` 610 通过、`npm run lint` 干净、e2e smoke 通过。

### B06 · serve 层行为基线（拆 serve.mjs 之前先立网）

- 起因：T-020 要拆 `lib/node/serve.mjs`，但 manifest 字段、路由表、LLM 配置→转发、热重载 SSE 接线都只有零散断言（HTTP 层只有入口校验与运行时默认值两组），拆完没法证明行为没变。
- 新增 `__tests__/support/serve-sandbox.mjs`（复制 lib/host/scenarios 到临时目录、配清单/引擎缓存/`llm.local.json`、从副本 import serve），`serve-runtimes` 与 `serve-security` 的重复搭建迁过来删掉。
- 新增三份基线测试，**先在未改动的代码上全绿**：`serve-manifest`（manifest 字段与口径、`createInkLabServer` 返回值、对照工程与应用配置透传、运行时字段脱敏、路由表与页面选择）、`serve-llm`（本地档/环境变量/密钥文件优先级、requestDefaults 补缺、流式回传、503/502、启动期提醒）、`serve-watch`（hello/change 事件形状、忽略表接进 watcher、保存即推送回调、断线与关服务收尾；断言只认「文件出现/未出现」，不数批次）。
- 验证：`npm test` 629 通过、`npm run lint` 干净；`serve-watch` 连跑三次稳定。

### B07 · serve.mjs 拆出三块，只剩装配与入口校验（T-020）

- 拆分依据：服务里每个关注点都散在文件的 4–5 处（顶层纯函数 / `createInkLabServer` 里的配置块 / 路由块 / manifest 块 / `close()`），改一个关注点要在 667 行里到处翻；三块各自拥有明确的变化原因。
- 新增 `lib/node/serve-watch.mjs`（`createChangeBatcher`、忽略表、`createHotReload`：fs.watch + SSE 客户端 + 心跳 + 收尾，`onChange` 回调留给「保存即推送」）、`serve-llm.mjs`（配置合并/密钥文件/启动期提醒 + `createLlmProxy` 的 `manifest(port)`/`summary`/`handle(req,res)` + Origin 白名单与 CORS）、`serve-static.mjs`（前缀表 `serveFiles`、`safeJoin`、MIME、`lib/node/` 不下发、`deny`/`sendJson`/`sendHostPage`）。
- `serve.mjs` 667 → 325 行：参数解析、Host/跨站入口校验、manifest 装配、运行时注册表（serve 独用，留原处）、`createInkLabServer`、`main`。顶层纯函数的单测随模块搬到 `serve-watch.test.mjs`（攒批、忽略表）与 `serve-llm.test.mjs`（环境口、合并、补缺、Origin）；不留任何 re-export 垫片。
- 行为不变的证据：B06 基线测试在拆分前后同样全绿；28 个变异（忽略表断线、Origin 白名单、requestDefaults、lib/node 不下发、/engine 旧入口、safeJoin、关服务不收尾客户端/watcher……）全部被测试抓住，其中三处「关服务漏收尾」原先只会让测试挂住，现在由 `serve-watch` 的关服务用例按断言失败（关闭后不得再有热重载动静）；e2e smoke 与 CLI `inklab` 手动起服务（`/`、`/api/manifest`、`/api/watch`、`/host/lib/node/*` 404）均正常。
- 文档同步：AGENTS.md / 本文件的验证口径里 `serve.mjs` 改写成 `serve*.mjs`。

### B08 · adb 传输只有一套（T-012、T-024）

- 新增 `lib/node/adb.mjs`：`adbBinary()`（`ADB` 环境变量的唯一读取点，每次调用现读）、`exec`（真机层默认的外部命令执行器）、`adbShell`、`adbScreencap`、`parseAdbDevices`/`listAdbDevices`、`soleDeviceSerial`、`isNetworkSerial`。`device-wifi.mjs` 新增 `readyDevices`（列设备 → 只留 `state=device` → 按记下的地址重连一次 → 并入），供 `device-service.enable()` 与 `inklab-device` 的 `onlySerial` 共用。
- 迁移并删除旧实现：`process.env.ADB || 'adb'` 12 处 → 0 处；`adbShell`（原在 `device-info.mjs`）、`parseAdbDevices`/`soleDeviceSerial`（原在 `device-service.mjs`）、`isNetworkSerial`（原在 `device-logs.mjs`）各只剩一份，导入方全部改指 `adb.mjs`，没有 re-export 垫片；5 个模块各自的 `promisify(execFile)` 收成一个；`device-service.command()` 里两段相同的 screencap 与 `enable()`/`onlySerial` 里两段相同的「列设备 → 重连 → 并入」各收成一处。顺手删掉 `onlySerial` 从来没人传的 `execute` 形参。`FFMPEG`、`AIUI` 各只有一处读取，没有重复，不动。
- 防回归：ESLint 在 `lib/ host/ bin/ scenarios/` 里禁止 `'adb'`/`'ADB'` 字面量（含无插值的模板字符串，所以 `process.env['ADB']`、`Reflect.get(process.env, 'ADB')` 也进网）、`.ADB` 属性读取与 `{ ADB }` 解构，`adb.mjs` 自己除外（用纯运行时拼出来的键名仍可绕过：这是一张网，不是证明）；新增 `adb.test.mjs`（环境变量优先/空串回退/现读、列设备/shell/screencap 的 argv 与原始字节、单设备选择）与 `device-wifi.test.mjs` 的 `readyDevices`、启用时重连两条（此前 `enable()` 里的无线重连没有任何用例）。
- 行为不变的证据：对原仓库与新工作树各跑 8 种设备状态（无设备/一台/两台/未授权/USB+Wi-Fi 同一台/USB+Wi-Fi 不同台/记着地址能重连/记着地址连不上）下的 `inklab-device info`（假 `adb` 脚本），退出码、stdout、stderr 与 adb 调用序列逐字相同；21 个变异（环境变量不读/导入时定死、argv 丢 `-s`/`-p`/`-l`、不滤 `*` 行、单设备误选、`readyDevices` 不滤状态/不并入/重连误判、`enable()` 绕过重连……）全部被测试抓住（其中「wifi 里写死 `adb`」与「`enable()` 不重连」原先会存活，补了用例）。
- 验证：`npm test`、`npm run lint` 全绿（本批不涉及 `host/`、`serve*`、`e2e*`，不需要 e2e smoke）。

### B09 · device-service.mjs 拆出 HTTP 面、场景、OCR（T-021）

- 拆分依据：`device-service.mjs`（806 行）里有三块不碰会话状态、变化原因各不相同的代码——`/api/device/*` 的 HTTP 面（入口校验、令牌、路由表、录像上传收件）、场景装载与对照页、Vision OCR——和一个共享同一份可变会话状态的会话编排（lease/operation/serial/pushState/imu）。前者拆出，后者留着（D-005：再拆只是把状态读写搬进参数）。
- 新增 `lib/node/device-http.mjs`（`createDeviceHandler`；录像上传收件 `readRecordingBody` 是模块内函数）、`device-scenarios.mjs`（`loadDeviceScenarios`、`loadSimulatorScenarios`、`writeCompareReport`、`/app/` 引入映射的加载器钩子注册）、`device-ocr.mjs`（`createVisionOcr`，与 `device-ocr.swift` 同处）。`device-service.mjs` 806 → 567 行，只保留会话编排、命令/截图/录像落盘、`requestError`/`recordingType`/`MAX_DEVICE_RECORDING_BYTES`（HTTP 面按 `statusCode` 回响应、按同一份类型表预检）。`serve.mjs` 与测试改指新模块，没有 re-export 垫片；顺手把场景装载里「动态 import 一个已静态导入的 `node:fs/promises`」改成静态。
- 行为不变的证据：拆之前先在原代码上立基线并全绿——新增 `device-http.test.mjs`（入口校验、令牌分级、GET/POST 路由表只转认得的字段、请求体 256 KiB 上限、错误码映射、405/404）、`device-ocr.test.mjs`（此前零覆盖：非 macOS、只编译一次、编译失败不重试、读图失败降级）、`device-scenarios.test.mjs`（真机场景 JSON 校验/排序/去重、模拟器场景装载边界与对照页转义/基线优先，原有两条从 `device-real.test.mjs` 搬来）；拆后同一批用例不改断言全绿；42 个变异（路由转发多转字段、令牌/Host/Origin 校验去掉、状态码映射、OCR 重复编译、场景校验与排序、对照页优先级与转义……）全部被抓住；真实 `serve` 下 `/api/device/status`、令牌拒绝、`/api/device/scenarios`（用 `fixtures/cap-probe-app`）新旧输出逐字相同；e2e smoke 通过。
- 验证：`npm test`、`npm run lint` 全绿。

### B10 · 命令行取值域只有一份，matrix→e2e 的命令行成为契约（T-018 收窄）

- 先看 5 套解析循环到底重复了什么：缺值/未知旗标/数字解析的语义各不相同（见 D-006），合并循环要么改行为要么把差异搬进选项表，不做；真正「同一语义写了几遍」的是合法值清单与跨命令的命令行契约。
- 取值域归一：`--llm` 的 `off/live/record/replay` 原在 `e2e.mjs` 与宿主 `project.js` 各写一遍（`caps/llm.mjs` 里还有去掉 `off` 的第三份）→ `caps/llm.mjs` 导出 `LLM_MODES`，能力层的「装能力的三种」由它派生；`--lighting`、`--preview` 原在 `e2e.mjs` 里手写 id 清单，而 `lighting.mjs` 早有 `LIGHTING_PROFILES`/`PREVIEW_MODES` → 改用权威列表；`device-e2e.mjs` 的 `IMU_MODE_ARGS` 与 `imu-build.mjs` 的 `IMU_MODES` 逐项相同 → 删前者。所有报错文案逐字不变（清单由 `join` 拼出）。
- matrix→e2e：`matrix.mjs` 原先在 `main` 里内联拼子进程命令行（还靠 `splice` 去掉 `--no-video`），e2e 一旦改旗标名只有真跑矩阵才会发现。抽成 `e2eChildArgs`，`matrix.test.mjs` 把它的输出交给 `parseE2eArgs` 对拍。
- 页面下拉：预览/光照/相机/蓝牙/IMU 模式的候选项手写在 `host/index.html`、`host/device.html`，取值由代码解释，漂移时选中的值会被静默回落成默认。新增 `host-markup.test.mjs`：每个下拉的取值与顺序必须等于权威列表（不改成 JS 生成：标签是页面的一部分，生成会让 HTML 失去自说明，而测试已把漂移挡在合并之前）。
- 用法串（`cli-meta.mjs`）里写出的 `--llm`/`--preview`/`--imu` 取值也由 `cli-meta.test.mjs` 对账（`--imu` 的 `live` 只在工作台里用，命令行会被专门的报错挡下，所以用法串里不写）。
- 行为不变的证据：对改动前（`git archive HEAD`）与改动后各跑一批探针——26 组 e2e 参数（每个合法/非法取值、缺值、`--allow-external`/`--widget`/`--players`/`--scenario`/`--runtime` 组合）、serve/matrix/device 各自的解析、`createLanguageModelCapabilities` 的 7 种 mode、matrix 子进程命令行的 48 种选项组合（与 HEAD 里内联写法逐项对拍）——输出逐字相同；34 个变异（取值域少认/多认/不校验、报错丢合法值、模式表丢项或换序、matrix 命令行丢旗标/改口径/视频开关反转、用法串与页面选项漂移、权威列表增项）全部被测试抓住（变异脚本每次还原后断言文件逐字节回到原样，整轮前后工作树哈希一致）。
- 验证：`npm test` 662 通过、`npm run lint` 干净、e2e smoke 通过（宿主 `project.js` 与 `caps/llm.mjs` 有改动）。
