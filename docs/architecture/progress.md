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

### B11 · 单次摘要、等待、传感器名与重力：小重复各收成一份（T-010 / T-011 / T-013 / T-025 / T-041）

- 摘要：`sha256`/`md5` 十三处各写各的（4 个本地 `sha256` 小函数、`project-source` 的 `digest(algorithm, bytes)`、`device-agent` 的 `md5Of`、几处内联的 `createHash(…).update(…).digest('hex')`）→ 新增 `lib/node/hash.mjs`（`sha256Hex`、`md5Hex`：字符串按 UTF-8，输出小写十六进制），迁完即删旧写法。名字带 `Hex` 是因为编码也是契约的一部分，同时避开 `installAgent({ md5 })` 这类同名形参的遮蔽。其中三处摘要是跨进程/跨版本的约定，迁移前先在原代码上用独立算出的期望值钉住：浏览器存储命名空间（`inklab-` + 工程路径 sha256 前 16 位，换算法等于让玩家席位里已存的数据全部「消失」）、真机锁目录名（sha256(序列号)，换了算法新旧工作台互相看不见对方的占用）、`.aix` 的 sha256/md5。没迁的两处有理由：`npm-engine` 的完整性校验按清单里声明的算法动态取（`createHash(m[1])`，不是固定算法）；`project-source.snapshotHash` 是边遍历边喂的增量哈希（带说明的 eslint-disable）。
- 等待：Node 侧 4 份本地 `sleep`（`device-wifi`/`device-agent`/`download`/`device-service`）、3 处内联（`device-e2e` ×2、`e2e-browser`）与 `device-driver` 的默认实现 → 一律 `node:timers/promises` 的 `setTimeout as sleep`，不再有自己的代码。宿主 `stage.js` 传给 `createDriver` 的 `sleep` 与它的默认值逐字相同，删掉。
- 传感器名与重力：`SENSOR_NAMES`（原在 `caps/sensors.mjs`）与 `TRACE_SENSORS`（原在 `imu-trace.mjs`）都是 `Object.keys(SENSOR_AXES)`；重力 `9.81` 在 `head-pose.mjs` 有常量、`sensors.mjs` 与 `sensor-trace.mjs` 各写一个字面量 → 都进 `caps/contract.mjs`（`caps` 不能 import `lib`，只能落在 `caps` 里的契约表旁），`TRACE_SENSORS` 删除。两处传感器下拉并入 `host-markup.test.mjs`（只要求不多不少，顺序各页自定）。顺带删掉 `imu-build.walk` 从没被读过的 `base` 形参。
- 防回归：ESLint 在同一条 `no-restricted-syntax` 里加了 `createHash('sha256'|'md5')`（含 `crypto.createHash(…)` 成员调用），`hash.mjs` 自己除外；用临时违规文件验证过——直接调用、成员调用、双引号、无插值的模板字符串都被抓，`sha1` 与变量算法名不拦；`hash.test.mjs` 用公开标准向量钉住算法与编码。`sleep` 不加守卫（D-011）。
- 没做的（理由见 backlog）：浏览器侧 `sleep` 公共模块（D-008）、合并两份语义不同的 `walk`（D-009）、合并 JPEG mime 与 camera/bluetooth 同形 normalize（D-010）。
- 行为不变的证据：对改动前（`git archive HEAD`）与改动后各跑探针——目录与 `fixtures/minimal.aix` 两种工程源的身份（sha256/md5/bytes/version）、`diffProjectSnapshots`、锁目录名与持有者、`DEFAULT_BASELINES`、深蹲合成轨迹、`head-pose` 的导出——输出逐字相同；真实跑一遍 `inklab-matrix`（一条 lane、一种光照、smoke 场景），新旧两棵树产出的 `matrix-run.json` 里截图的 `bytes`/`sha256` 逐字相同（矩阵里写截图摘要的那一行在 `main` 编排里，单测够不到，用这次对拍代替）。
- 变异验证：41 个变异里 25 个当场被抓、16 个存活；存活的暴露出迁移触到却没人断言的行为，补了用例——`buildPackage` 的 md5 此前零覆盖（真机靠它认「装的是不是这一份」）、截图登记的 sha256 只和自己比、OCR 二进制名只测了前缀（源码一改该重编译）、下载重试只测了上报的等待时长没测真的等、录制行与真机下发命令里对未知传感器的拒绝没有用例、深蹲轨迹的重力基线没人断言——补完这 9 个全被抓住。仍存活的 7 个是等价变异或只在真机/浏览器里才走到：矩阵里的截图摘要（见上，用真实矩阵对拍）、把轮询里的等待缩成 0 或删掉（只影响空转）、可注入等待的默认值（测试总会注入假等待）。经验：变异脚本被 `kill` 时会把变异留在文件里（本批遇到一次，靠整轮前后的工作树哈希核对发现并还原），脚本现在在收到 SIGTERM/SIGINT 时先还原。
- 验证：`npm test` 668 通过、`npm run lint` 干净、e2e smoke 通过（`stage.js`、`caps/contract.mjs`、`sensors.mjs`、`serve.mjs`、`e2e-browser.mjs` 有改动）。

### B12 · 兼容面、自动化面、零依赖与 README 对照成为机器契约（T-042 / T-043 / T-044 / T-049）

- 这一批没有改产品代码：把几件「改了会让用户悄悄坏掉」、此前只靠约定或同义反复式测试守着的事，变成会失败的契约。
- 兼容面金标准（T-044，`compat-golden.test.mjs`）：`caps-llm.test.mjs`/`stamp.test.mjs` 验证的是「同输入同输出、不同输入不同输出」，算法整个换掉它们照样全绿。这里把具体值钉死——录像键 11 种请求形态（每种易变片段的占位符与边界、图片只按长度、工具按名排序与参数稳定序列化、`stream` 进键、缺字段缺省、非 JSON、非对象）、`hash16` 两个通道各自需要补零的输入、`stableStringify` 与归一化后的形状、`CASSETTE_VERSION`；基线指纹的文件哈希（FNV-1a 64，文本与字节同口径、补零、中文按 UTF-8）、`bundleHash`、`createSourceStamp` 的各分量与 12 位展示（`build` 优先于 `version`、缺省 DPR、中文场景名）。文件头写明改动前提：CHANGELOG 里交代哪些录像会未命中、哪些基线要重新 `--accept`。这份测试在原始基线 `250fa1b` 上同样通过（17/17），即前 11 批没碰过这两套算法。
- 零运行时依赖（T-042）：`package.test.mjs` 断言 `package.json` 没有任何依赖字段；`nonBuiltinImports` 规则让 Node 侧（`bin`、`lib/node`、`scripts`）产品代码只许 import `node:` 内置与仓库内文件——此前只有浏览器侧管这个，Node 侧误 import 一个 devDependencies 里有的包，开发机照常跑，到用户那里才炸。当前仓库零违规（`eslint.config.mjs` 属根配置、`wx` 属运行时提供，都不在范围）；`createRequire`/`import(变量)` 读不出说明符，写在规则注释里作为已知盲区。
- README 对照（T-043，`readme-parity.test.mjs`）：中英文 README 不可能逐字对照，改比与语言无关的五样（章节层级序列、`--旗标`、`inklab*` 命令名、环境变量、引用的仓库路径）；章节比对时代码围栏不算，路径比对时算（围栏里的路径也是引用）。写这条时核对过：当前五样全部一致，没有历史欠账。
- 自动化面（T-049，`automation-surface.test.mjs`）：`window.__inklab` 的成员散在三处字面量里（`state`、`Object.assign(state, …)`、多玩家页的 `facade`），没有一处声明「这是对外承诺」。新增 `AUTOMATION_SURFACE` 登记下游在用的 9 个名字（`stages`/`recording`/`driver`/`previewMode`/`lighting`/`startRecording`/`stopRecording`/`runScenario`/`press`），`module-graph.mjs` 加 `objectLiteralKeys`（AST 读对象字面量的键，遇到展开或计算键直接报错而不是读漏）。对账三条：登记成员在单玩家页上就有（不能靠多玩家 facade 撑着）；只在 facade 里才有的成员固定为 `activePlayer`/`clearAllCaches`/`selectPlayer`（否则一个成员从 state 里悄悄移到 facade，单玩家页就丢了它而测试全绿）；文档、宿主注释、e2e 驱动与示例场景里写到的 `__inklab.<成员>` 必须存在。写出来的第一个结果就是抓到一处真实文档错：`runtime-notes.md` 把探针写成 `window.__inklab.probe.calls`，实际挂在 `stages[i].probe`，已改正。已知盲区（只看第一段名字、不认别名与方括号写法、不扫 `__tests__/`）写在测试头注里。
- 变异验证：64 个变异（改录像键的每种占位符/边界/哈希常量/补零/版本号、改指纹的偏移基/素数/分隔符/分量顺序/编码、`package.json` 与 Node 侧引入依赖、README 增删一个旗标/命令/变量/路径/章节、重命名 `state`/方法/`facade` 成员或让字面量找不到、文档与驱动里写错成员名）中，61 个第一轮就被新测试抓住；存活的 3 个都指出了真实缺口并补了用例——10 位数字（秒级时间戳）的下界没人测、非 ASCII 文本的 UTF-8 口径没人测（原先所有向量都是 ASCII，换成逐字符取低 8 位照样全绿）、把一个成员从 `state` 挪到 facade 会被「并集」掩盖。补完全部 64 个被抓住。变异脚本这次改成先只跑新守卫的测试文件（每个变异一秒左右），没抓住才升级到全量；全量每个变异要近两分钟，64 个得跑近两小时，改完整轮一分多钟。
- 验证：`npm test` 698 通过、`npm run lint` 干净；产品代码无改动，不需要 e2e。

### B13 · 页面 URL 参数有了总表，座位总数只有一处解析（T-016 / T-017）

- 先量清楚散布：对产品代码里所有 `URLSearchParams` 读写用 AST 扫描，得到 20 个参数名（与 map 里手抄的清单逐项一致），读写分散在 18 个文件；其中相机/蓝牙/运行时/LLM 型号早已是 `xxxFromSearch(search)` 的形状（谁懂这个值谁解析），这部分不动，不在宿主里再套一层统一读取器——那只会多一层转发。真正没有出处的是两样：「页面到底认哪些参数」与「切换工作台模式时带哪些」。后者是 `workbench-modes.js` 里一份手写白名单，与读取方之间没有任何东西把它们对在一起。
- 总表：新增 `lib/page-params.mjs` 的 `PAGE_PARAMS`（名字、`forward`、一句话说明）与 `forwardedParams(search)`；`workbench-modes.js` 的私有白名单与循环删除，改用后者。转发的 12 个参数按原顺序排在表头，所以生成的链接逐字不变（见下）；不转发的 8 个（座位身份、一次性动作、`widget`）原样不转发——`widget` 该不该带仍是待确认的 Q-002，现在翻一个布尔值即可，并修正了 Q-002 的误记（`runtime` 本来就在转发之列）。
- 对账：`module-graph.mjs` 新增 `searchParamNames`（AST：`new URLSearchParams(…)`、任何东西的 `.searchParams`、以及绑定到它们的变量〔声明、赋值、对 `searchParams` 的解构、别名〕上 get/getAll/has/set/append/delete 的字面量实参，无插值模板字符串也算），`page-params.test.mjs` 要求产品代码用到的参数与登记表**逐项一致**：新参数必须先登记并表态转发与否，删掉最后一处用法时也要删表项。扫描顺带确认 `workbench-modes.js` 仍在用登记表：一旦不再 import，`page-params.mjs` 就成了孤儿模块，`architecture.test.mjs` 会红。`module-graph.mjs` 把「先按模块、再按经典脚本解析」抽成 `parseSource`，三处共用。扫描器的已知盲区写在 `searchParamNames` 的注释里（非字面量参数名、函数形参上的读取、`location.search.includes('x=')` 式字符串匹配、藏在字符串里的代码）；眼下唯一用到盲区的是 `e2e-doc`——读在 CDP 注入的 eval 文本里，靠写端 `buildPageUrl` 撑住登记，已写进 `page-params.test.mjs` 的头注。
- 座位总数：`player-count` 在宿主 5 处各自解析（两处 `Number(… || 1)`、三处 `Number(…) > 1`），其中一处还进了基线指纹的 `players:N`。收成 `multiplayer.mjs` 的 `seatCountFromSearch`，与写入它的 `playerUrl` 同处，往返有测试。`playerUrl` 只会写 1–6 的整数，这些输入上行为逐字不变；手敲的非法值（`0`、`7`、`2.5`、`x`）此前五处各算各的，现在一律按单人。
- 行为不变的证据：(1) 在最小假 DOM 里分别跑改动前后的 `workbench-modes.js`，32 组（2 种页面 × 16 种地址栏：空串、各参数单个与全套、空值、重复参数、百分号编码、中文值、`simulator`/`hybrid-seat` 等）三个导航链接的 `href`、标签、`aria-current` 与 `hidden` 逐字相同；(2) 真浏览器（headless Chrome）里分别起改动前后的服务，三种地址下导航链接逐字相同，新模块 `/host/lib/page-params.mjs` 返回 200（改动前 404，符合预期——没有这个模块）；(3) 3 玩家的 multiplayer 场景在改动前后两棵树上各跑一遍，源码指纹（`51865e19bbf4`，其中含 `players:3`）与截图的 sha256 前缀（`09c0426cf83963ec`）逐一相同。
- 独立复审（只读、在拷贝上做实验）：用自己造的 428 组地址栏对拍 `forwardedParams` 与旧循环（含重复键、空值、编码、全表项），三个导航链接零差异；三个页面入口都以 `<script type="module" src="/host/workbench-modes.js">` 加载、`/host/lib/page-params.mjs` 由现有的 `lib/` 映射提供（`lib/node/` 挡在外面）；`lib/page-params.mjs` 无 `node:`/`Buffer`/`process`。唯一实质性发现：扫描器认不出 `const { searchParams } = new URL(…)`、赋值绑定、别名与无插值模板字符串，用这些写法读未登记参数能躲过对账（当前产品树没有）——已补上这四种识别并各配断言，剩下的写进盲区注释；测试夹具里原来只声明不断言的那行解构因此有了断言。手敲非法 `player-count` 的行为变化（复审也列为低）如上所述，属有意。
- 变异验证：33 个变异（翻转转发开关、删表项/多登记/拼错名、转发不看登记/丢空值/改顺序、宿主多读一个未登记参数、读/写处名字拼错、`workbench-modes` 不再用登记表、座位数上下界/整数/缺省/读错参数名；扫描器的 13 个识别分支：各读写方法、`new`、`.searchParams`、绑定变量、赋值、别名、解构〔含改名、默认值、计算键〕、模板字符串〔含插值〕、声明无初值）全部被测试抓住，每个都是新增守卫自己抓到的。扫描器按复审意见扩充之后，原来针对旧扫描器的 5 个变异换成了这 13 个。
- 没做的：给宿主里「裸 `new URLSearchParams(location.search)`」加 ESLint 禁令——合法的读取点十几处（各模块自有的 `xxxFromSearch`、`workbench-modes` 的初始读取），禁了只会把它们逼成一层转发；总表对账已经把「用了没登记」挡在合并之前。
- 验证：`npm test` 702 通过、`npm run lint` 干净、e2e smoke 与 3 玩家 multiplayer 场景通过（宿主与 `lib/multiplayer.mjs` 有改动）。

### B14 · 「Host 头是不是回环名」只有一种口径（T-052）

- 发现：这是 DNS 重绑定的防线，却有三份各写各的——`serve.mjs` 的入口校验（`/^(127\.0\.0\.1|localhost)(:\d+)?$/i`，端口可有可无、不分大小写，注释里写明「端口不核对」），`device-http.mjs` 与 `device-service.mjs` 的 IMU 实时通道 upgrade 各一份更严的 `/^(127\.0\.0\.1|localhost):\d+$/`（必须带端口、区分大小写）。真机 HTTP 面前面本来就有 serve 的这道校验，所以它多出来的严格没有安全价值（IMU 实时通道的 upgrade 不经 serve 的入口校验，Host 判断是它唯一的一层，口径换成主服务那份之后仍只放回环名），只造成同一台服务上口径不一：对拍实测，`Host: localhost`、`127.0.0.1`、`LOCALHOST:<端口>` 这类写法主服务 200、`/api/device/status` 403。
- 做法：新增 `lib/node/loopback.mjs`（只有 `isLoopbackHost` 一个函数，把「为什么只认回环名、为什么不核对端口」的理由留在这里），serve 的入口校验、真机 HTTP 面、IMU upgrade 三处全部改用它，两份严格正则删除；`inklab-host.test.mjs` 里原来测它的用例移到 `loopback.test.mjs`。ESLint 的同一条 `no-restricted-syntax` 里加「含 `localhost` 的正则字面量」：别处再写一份会当场红，唯一的例外是 `e2e.mjs` 里判「页面真连到了哪些非本机域名」的那条（含 IPv6 回环，问的是另一个问题），带原因的 eslint-disable。
- 行为变化（有意、唯一）：真机 HTTP 面与 IMU upgrade 随之放宽到与主服务一致——Host 里端口可有可无、大小写不论。放进来的仍然只有 `127.0.0.1`/`localhost` 这两个回环名，Origin 同源与 `sec-fetch-site` 的检查原样保留。`device-http.test.mjs` 里原先把 `Host: localhost`（不带端口）当作该拒的样本，这一条随口径统一改为放行，并补上与 `isLoopbackHost` 逐项对齐的样本表。
- 防回归：`__tests__/support/loopback-hosts.mjs` 的样本（回环写法 6 个、非回环 14 个，含前缀/后缀/端口/点号当通配等花样）同时喂给 `isLoopbackHost`、真机 HTTP 面（200/403）、IMU upgrade（101/403，用会话里真实的令牌；此前这条测试用的是错令牌，两个 Host 都被令牌挡下，根本没测到 Host 判断）与整个服务的入口校验（`serve-security.test.mjs` 在原有的几个 Host 之外也循环这张表）。
- 证据：改动前后各起一个真服务，对 22 个 Host 头（大小写、带/不带端口、前后缀、IPv6、`0.0.0.0`、非法端口等）分别打 `/api/manifest` 与 `/api/device/status`：`/api/manifest` 22 项完全相同；`/api/device/status` 只有 6 项由 403 变 200（`LOCALHOST:<端口>`、`Localhost:<端口>`、`LocalHost:1`、`127.0.0.1`、`localhost`、`LOCALHOST`），全是回环名，其余 16 项相同。14 个变异（正则丢 `i`/开头锚/结尾锚、要求端口、端口随便写、不认 localhost、点号不转义、前缀放宽成 `x?localhost`、空 Host 算回环；三处各自改回私有正则或不查 Host）全部被抓住——点号与 `x?localhost` 两个最初漏网，补了 `127x0x0x1`、`xlocalhost` 等样本后抓住；变异是一次性的手工脚本，不入库。ESLint 守卫用一份临时的私有正则验证会红、删掉后恢复干净；它的盲区（字符串比较、`new RegExp` 拼出来的写法）写在 `loopback.mjs` 的头注里。
- 独立复审（只读、在拷贝上做实验）：22 项 Host 对拍与我的结果一致，另加的一批（带 userinfo/路径/百分号编码/IDN、重复 Host 头）里没有任何一项把非回环名放进来；指出三处：IMU upgrade 不经 serve 校验（文案已改）、样本缺 `xlocalhost` 类前缀（已补）、`map.md` 说 `serve-security` 共用样本表而实际没接（已接上）。另两条属实但不由本批引入、也不处理：`Host: LOCALHOST:<端口>` 配小写 `Origin` 会被真机 HTTP 面的同源比较拒掉（改动前这个大写 Host 本来就 403，浏览器自己也只发小写，不是回退）；Node 对重复的 `Host` 头取第一个（解析层行为，浏览器不会发）。
- 验证：`npm test` 702 通过（新增 1 个、移走 1 个）、`npm run lint` 干净、e2e smoke 通过。
- 没做的：`serve-llm.mjs` 的 `allowedLlmOrigin`（Origin 白名单，两个回环名按同端口拼出来逐字比较）与 serve 的跨站检查、真机 HTTP 面的 Origin 同源检查口径各不相同，是有意的（LLM 转发路由页面按 `localhost` 访问、对 `127.0.0.1` 的页面是跨域；真机接口要求严格同源），不并进来。

### B15 · e2e 跑测按「LLM 一侧 / 取证一侧」拆开，落盘的录像带版本号只取一处（T-022；顺带评估 T-023 / T-026）

- 发现：`e2e.mjs` 876 行里住着五件变更原因各不相同的事——命令行与页面 URL、场景级 LLM 声明与录像带（纯逻辑 + 一个写盘函数）、网络账面摘要与单场景结论（纯逻辑）、截图/录屏经 CDP 落盘、跑测编排。前四件各自可单测，却挤在一个文件里：改「LLM 模式怎么合并」和改「报告里的结论口径」是两个人的事，落在同一个文件上就会互相冲突。
- 做法：拆出 `lib/node/e2e-llm.mjs`（`resolveScenarioLlm`、`sameLlmConfig`、`shouldNavigateForScenario`、`describeLlm`、`cassetteTargetFor`、`pinCassetteModel`、`addToCassetteBucket`、`saveCassettes`）与 `lib/node/e2e-evidence.mjs`（`summarizeNetLog`、`judgeScenario`、`saveShots`、`fetchShotDataUrl`、`pullRecording`）。函数体逐字搬运（行多重集对账：除 `export` 关键字、头注释与 import 行外只剩一处有意改动，见下）；`e2e.mjs` 只剩命令行入口、`buildPageUrl`、跑测编排，541 行。没有留转出口：测试与 `e2e.mjs` 都从新位置直接 import；`PUBLIC_SURFACE` 登记的下游只用 `buildPageUrl`，不受影响。依赖方向 `e2e → e2e-llm / e2e-evidence → e2e-browser / caps/llm`，无环。
- 顺带抓到的单一来源泄漏：`saveCassettes` 写盘的 `version` 是字面量 `1`，而 `exportCassette()` 写的是 `CASSETTE_VERSION`；录像带版本一旦升级，`--llm record` 落盘的文件会还写着 1。现在取同一个常量（当前值同为 1，输出不变）。
- 测试跟着模块走：`e2e.test.mjs` 只留参数、URL、DevTools 地址、`--runtime`；LLM 的 13 个用例迁到新增的 `e2e-llm.test.mjs`；场景结论与网络账面迁入 `e2e-evidence.test.mjs`。30 个原有用例逐个核对过名字，一个没丢，断言内容不变（只有「场景结论」用例里夹带的 `expectOutcomes` 透传断言拆成了独立用例，因为它测的是 LLM 声明而不是判词）。读 `e2e.mjs` 源码的那条守卫测试改为在 `e2e.mjs` 里找 `e2eShotReport`（必须带 `includeDataUrls: false`）、在 `e2e-evidence.mjs` 里找 `e2eShotSlice`。
- 补的缺口：录像带归桶与落盘（`--llm record` 的最后一段，「录一遍 → 提交 → 以后 replay」）此前零测试，现在有两条——同目标多场景并桶、同请求后录的覆盖先录的、`--save-cassette` 顶掉目标、没有 key 的条目不收、钉模型后键按归一化请求重算；落盘的版本号取 `CASSETTE_VERSION`、`_读我` 里的来源/钉模型/不含密钥说明、空桶不落、发布包不能写。
- 行为不变的证据：改动前（`git archive HEAD`）与改动后各用同一份工程副本真跑——`smoke`、`aiui-017-conformance`、`asr-stream` 三个场景先 `--accept` 收基线，再不带 `--accept` 对着基线跑一遍（走到「工程已有基线才强制比图」的分支），外加 3 玩家的 `multiplayer`：`last-run.json` 抹掉路径、时间戳、端口与耗时后逐字段相同（唯一差别是我给两份工程副本起的目录名），报告里的截图 PNG、基线 PNG 逐字节相同，基线元数据除 `capturedAt` 外相同，stamp 与终端输出一致。`--llm record/replay` 的真实链路没有可用的在线场景可跑，由上面的单测与变异覆盖。
- 变异验证：17 个变异（版本号写成 2、空桶也落盘、发布包也允许写、同键保留先录的、不钉模型、桶不记 pin/来源/回写、`apiStyle` 缺省改口径、没 key 的条目也收、`_读我` 改词/不列来源、目标不看命令行、不建目录、不返回相对路径；runner 取截图不经分片）。15 个被新测试抓住；存活 2 个——版本号字面量回潮（取值相等的等价变体，`compat-golden.test.mjs` 把 `CASSETTE_VERSION` 钉在 1，升级时这条会逼人回头看）与 runner 里取截图的接线（只有真跑浏览器才走到，上面的对拍就是它的证据）。
- 独立复审（只读、在拷贝上做实验）：13 个被搬函数逐个与原件比对一致；依赖无环、`PUBLIC_SURFACE` 成立；全仓库没有人再从 `e2e.mjs` 拉已搬走的名字；读源码的守卫测试没有空转（把 `includeDataUrls` 改成 `true`、去掉 `e2eShotSlice` 调用都会红）。指出两处：D-013 写了「没有测试兜住这段网络代码」不准确（下载重试有 `fetch-engine.test.mjs`/`download.test.mjs`，只是四处提示闭包里仅 glue/wasm 那处的文案有断言），已改写；`_读我` 里「不含任何请求头」那句没人断言，已补；另外「同一场景重复归桶会重复登记来源」「首桶没有 apiStyle 时后来的不补」不是真实路径（一个场景一轮只归一次桶，落盘时有缺省口径），不处理。
- 评估后不做：T-026（长按两份实现）→ D-012——共享的 `TOUCH_LONG_PRESS` 已是单一来源，剩下是同一四步序列落在虚拟时钟与真实时钟两种模型上；T-023（`fetch-engine.mjs`）→ D-013——同一条流水线，拆开只是把进度与规划结果在模块间传来传去，`engine-update` 的动态 import 是有意的懒加载。
- 验证：`npm test` 705 通过（新增 3 个）、`npm run lint` 干净、e2e smoke 与 3 玩家 multiplayer 通过（`lib/node/e2e*.mjs` 有改动）。

### B16 · 设计令牌：颜色只在 `theme.css` 定义，并且有测试守着（T-053）

- 发现：`host/theme.css` 头注释写着「颜色只在这里定义；页面样式只引用变量」，但没有任何东西守这条规则。逐个样式表数：`device.css`、`simulator.css` 各有几处写死的 `#000`（模拟屏幕的黑底，共 8 处）、一处 `#a7b4ae`（屏上占位文字）、两份逐字相同的 `0 8px 26px rgba(0,0,0,.18)` 阴影；`workbench-modes.css` 的 9 处是给 `var()` 留的暗色回退值，`players.css` 整份是自带的暗色调色板——后两者都是 Q-001（`players.html` 不加载 `theme.css`）的后果，属于待确认，不动。顺带核对：宿主脚本与 HTML 里没有颜色字面量；所有 `var(--x)` 都有人声明、没有拼错的；`theme.css` 的令牌没有无人引用的。
- 做法：`theme.css` 的 `:root` 加三个与主题无关的令牌——`--screen-black`、`--screen-text`、`--screen-shadow`（被模拟的眼镜屏幕物理上就是黑底，浅色/深色主题下都一样，所以暗色块里不覆盖）；`device.css`、`simulator.css` 的 11 处字面量全部改成引用，两份样式表归零。
- 守卫（`design-tokens.test.mjs`）：① `theme.css` 之外的样式表没有颜色字面量——只看声明块里的内容（选择器里的 `#id` 不算），抹掉注释、字符串与 `url()`，认 `#hex`、`rgb()/hsl()/hwb()/lab()/lch()/oklab()/oklch()/color()` 和 148 个颜色名，不认 `transparent`/`currentcolor`/变量名里的颜色词；Q-001 的两个文件按个数登记（`players.css` 15、`workbench-modes.css` 9），只许减不许增，少了也要回来改表；② 每个 `var(--x)` 都有人声明（样式表里，或脚本 `style.setProperty`，如 `--entry-aspect`）——拼错变量名不会报错，只会让那条声明悄悄失效。两个扫描器各有自测。
- 行为不变的证据：真浏览器（headless Chrome）里对改动前后的两棵树各起服务，对 4 种页面（模拟器、`embedded` 玩家座位、`/device`、`/?players=2`）× 浅/深两套主题，逐个元素取 16 项颜色类计算样式（颜色、背景、四边框、轮廓、阴影、文字阴影、caret、fill、stroke 等），共 2 362 条记录，改动前后逐项相同；对拍脚本先用同一棵树跑两遍确认无噪声（关掉过渡动画后 0 差异），再做正向对照——把三个令牌各改一点点（黑底 `#000`→`#010101`、文字色末位 +1、阴影透明度 .18→.19）就在预期的元素上冒出 32 处差异，说明这套对拍能抓到值的细微变化。为覆盖运行中才出现的规则，页面里补了合成的 `.recording-card video`、`.shots img`、`.optical-stage` 等元素。
- 变异验证：17 个变异（把字面量写回 `#000`/颜色名/`rgba(`、变量名拼错、`players.css` 多一处/少一处、删掉 `theme.css` 里的令牌、扫描器丢颜色名/把选择器算进去/只认 3、6 位十六进制/不认脚本设的变量/不抹字符串与 `url()`/漏掉带回退值的引用/漏掉反引号/声明要求冒号紧跟、`theme.css` 也按页面样式查、只改令牌取值）里 16 个被守卫抓住——中途发现「引用扫描漏掉带回退值的写法」存活，补了变量扫描器的自测后被抓；存活的那个只改令牌取值，不在守卫的职责内，由上面的计算样式对拍抓到。
- 没做的：给 `workbench-modes.css` 的回退色、`players.css` 的暗色调色板换成令牌——它们存在的原因是 `players.html` 没有 `theme.css`，要改就得先决定 Q-001（让该页面也跟随主题），那是可见的外观变化。
- 验证：`npm test` 709 通过（新增 4 个）、`npm run lint` 干净、e2e smoke 通过（`host/*.css` 有改动，宿主页面在真浏览器里对拍过）。

### B17 · 测试共用一只假钟（T-045）

- 发现：能力模块的计时全是注入的，测试于是各自造「手动推进」的假钟——`caps-net`、`caps-llm`、`caps-speech`、`serve-watch`、`caps-sensors`、`caps-media` 六个文件里各一份，`caps-bluetooth`、`head-pose`、`device-imu` 三个用例里内联一份，共九份。它们是同一个东西的九种写法，且细节悄悄不同：同一时刻的先后（按登记序 / 按排序）、负数与脏延迟要不要钳到 0、`advance` 之后排空 await 链的强度（8 个微任务 / `setImmediate`）、回调里看到的是自己的到点时刻还是窗口末尾、句柄是数字还是对象。下一个写新能力测试的人只会再抄一份。
- 做法：新增 `__tests__/support/fake-clock.mjs`——`createFakeClock({ start })` 给出 `now / setTimeout / clearTimeout / sleep / pending`，同步的 `tick(ms)`、异步的 `advance(ms)`（每触发一只、拨完之后都排空事件循环，被测代码里再长的 await 链也跑得完，断言前不用手写 flush）、`fireNext(lateBy)`（只触发最早的一只并让时间多走 `lateBy`，模拟后台标签页的计时器节流）。九份旧实现全部删掉，调用方迁过来；`caps-sensors` 里 35 处 `advance(` 改叫 `tick(`、2 处 `fireNextLate(` 改叫 `fireNext(`，`device-imu` 里「每次晚 3ms」的手写轮改成 `while (clock.pending() …) clock.fireNext(3)`。迁移不改任何断言。
- 刻意没并的：`driver.test` 的钟（睡多久时间走多久并记 `waitedMs`——测的就是驱动层的记账）、`asr-stream` 的钟（没有时间概念，只放行排队的回调）、`timers.push(fn)` 只收回调的小桩，以及 `device-wifi`/`device-real`/`evidence` 里按剧本推进的设备时间变量。并进去要给计时器轮加一堆开关，见 D-014。同一条 D-014 里还记了：临时目录（36 处）与本地 HTTP 小服务（12 处）评估后不收成公共 helper。
- 守卫（`fake-clock.test.mjs`，12 个用例）：钉住假钟自身的口径——同刻按登记先后、窗口末尾刻度也触发、时间不倒退（负延迟、负拨表量、`fireNext` 晚到之后其余已过期的定时器）、`clearTimeout`（含回调里摘掉同窗口的另一只）、`advance` 排空长 await 链且能跑完「await 之后才排出来的定时器」、`sleep` 释放顺序、零间隔自我重排时报错而不是死循环；再加一条扫描：`__tests__` 里除 `support/fake-clock.mjs` 之外，不许再出现 `{ at/due: 时间变量 + 延迟 }` 形状的手写计时器轮（启发式，拦的是照抄，不是蓄意绕开；扫描特征码有自测，往测试目录放一份手写轮会红、写在注释里不会）。
- 变异验证：对假钟做了 20 个变异（同刻先后反了、窗口末尾刻度不触发、时间倒退、不钳负延迟/脏延迟、`clearTimeout` 空操作、`sleep` 忽略时长、`pending` 计数错、`tick` 不停在窗口末尾、`advance` 每只之后/拨完不排空、`fireNext` 忽略 `lateBy`/允许倒退/同刻先后反了/不摘已触发的、`tick` 不钳负拨表量、两处去掉自我重排保护、`now` 不随拨表变、起点默认值不是 0）。第一轮只抓住 14 个，存活的 5 个（时间倒退、负延迟改变排序、`advance` 每只之后的排空、`fireNext` 同刻先后、负拨表量）都是测试缺口，补了断言；另有一个（`clearTimeout` 空操作）本该被专属测试抓住却只被调用方抓住——原用例拨的窗口没越过被摘定时器的到点时刻，一并补上。补完后 20 个全被专属测试抓住（去掉自我重排保护的两个靠挂死被超时判红）。
- 独立复审（只读、在拷贝上做实验）：无阻塞项。九个迁移点逐个对比了旧钟与新钟的语义差异，没有找到迁移后检出变弱的情形（对 `net` 延迟、`media` 拍照延迟等生产代码做了延迟变异，迁移前后检出一致）。提了三点：① `caps-net` 的延迟用例在被测代码回归时会**永远挂住**而不是变红（`await slow` 一直等不到）——不是迁移引入的，是 `npm test` 没有超时，见 T-054；② 扫描守卫是启发式的，补了一句说明；③ 没有「回调里摘掉另一只」的用例，补了。
- 验证：`npm test` 721 通过（新增 12 个）、`npm run lint` 干净；只动了测试，不涉及 `host/`、`lib/`，所以没跑 e2e。

### B18 · `npm test` 带单用例超时：回归时挂住变成变红（T-054）

- 发现：B17 的独立复审在 `caps-net` 上做延迟变异（`await sleep(delayedMs)` 改成 `+ 1`）时发现，这条延迟用例不是变红而是**永远挂住**——`await slow` 等一个永远不会落定的 promise，而 `node --test` 默认没有超时。亲手复现：同一个变异下 `node --test __tests__/caps-net.test.mjs` 超过 60 秒不返回；加上 `--test-timeout=5000` 就在 5.1 秒红，报 `test timed out after 5000ms`。这只是其中一处：凡是被测代码回归后会等不到某个结果的用例（拨完假钟直接 `await` 被测 promise、等服务器回应、等子进程退出……）都是这个形状，逐个改成「先断言落定再 await」既治不完、也不该靠每个用例各写一遍；CI 上则只能干等平台的作业超时。
- 做法：`package.json` 的 `test` 脚本加 `--test-timeout=120000`（每个用例至多 2 分钟）。依据：整套 722 个用例里最慢的两个（引擎站点发现的重试、真机「打开」的真实等待）分别约 14 秒与 10 秒，留 8 倍以上余量；整套耗时不变（约 25 秒）。`package.test.mjs` 加一条断言钉住旗标不被删（取值须是正整数）；该文件头注释顺带改成「package.json 与发布包的内容」。
- 没做的：给 `CONTRIBUTING.md` 里的单文件写法 `node --test __tests__/<file>.test.mjs` 加旗标——那是本机手动跑，挂住可以直接中断，加了反而要多记一个参数。
- 变异验证：5 个（去掉旗标、取值 0、取值不是数字、数字后拖尾巴、旗标没带取值）全部被抓住。
- 验证：`npm test` 722 通过（新增 1 个）、`npm run lint` 干净；只动了 `package.json` 与测试，不涉及运行时代码，没跑 e2e。

### B19 · 主题存储键单一来源，并修好模拟器页主题刷新后丢失（T-019）

- 发现：`'inklab.theme'` 在三处各写一份字面量——首帧脚本 `theme-init.js`、模拟器页 `prefs.js`、真机页 `device.js`。收成单一来源时发现它们**根本没存在同一个地方**：`host/entry.js` 在加载 `inklab.js` 之前用 `installPlayerStorage` 把模拟器页的 `window.localStorage` 换成按「应用 + 座位」加前缀的隔离视图（给被测应用用的），之后 `prefs.js` 写主题就进了隔离视图（`inklab-<hash>-player-1:inklab.theme`），而首帧脚本在换存储之前执行、读的是原始键——模拟器页上选的主题刷新后永远读不回来；真机页不装隔离，写的是原始键，所以只有「真机页 → 模拟器页」单向共享（`device.js` 里「主题与模拟器页共用」的注释只对了一半）。
- 做法：`lib/ui-preferences.mjs` 导出 `THEME_STORAGE_KEY`，`prefs.js`、`device.js` 引用它；`installPlayerStorage` 在替换前先留下原始存储的句柄，作为 `hostLocalStorage` 交出；`prefs.js` 新增一个 `storageFor(key)`——主题键走 `state.playerStorage.hostLocalStorage`，其余偏好仍走隔离视图（原因写在注释里：首帧脚本读得到的地方只能是原始存储）。`theme-init.js` 是经典脚本、不能 import，字面量保留，由测试对账。
- 刻意没动的：另三项偏好（控制台分组、说明开关、Inspector 折叠）今天能正常持久化，只是同样写在了应用的存储命名空间里（应用自己的 `localStorage` 会多出 `inklab.hints` 这类键，换工程/换座位偏好就回到默认）。该留在应用里还是迁成全局偏好是产品选择，且迁出会让旧值一次性回到默认 → Q-009。旧版本写在隔离视图里的主题值不迁移：它们从来读不回来，用户本来每次刷新都在重选，迁移只是为一份从没生效过的数据加兼容代码。
- 守卫：`ui-preferences.test.mjs`——键值钉在 `'inklab.theme'`（用户已存偏好的兼容面）；`host`/`lib`/`scenarios` 里这个字面量只许出现在 `lib/ui-preferences.mjs` 与 `host/theme-init.js`，且首帧脚本读的是同一个键；`prefs.js` 里主题键必须路由到 `hostLocalStorage`、其余仍走 `localStorage`（源码级守卫，只管路由的形状，守不住「键对了但存储拿错」这类语义，那一半由下面的真浏览器对拍兜）。`multiplayer.test.mjs`——`installPlayerStorage` 之后应用看到隔离视图、宿主句柄仍是原始存储，宿主写的偏好应用看不见、应用写的键带前缀。
- 行为证据（真浏览器，headless Chrome，改动前后两棵树各起服务）：模拟器页 `/` 点一下主题 → 刷新：改动前 `dark` → `light`（丢了），改动后保持 `dark`，再点再刷新同样保持；真机页 `/device` 的行为与之前逐步相同；跨页双向共享：模拟器页写、真机页读与真机页写、模拟器页读都一致（改动前只有后一个方向偶然成立）；非法存储值回到系统配色。全新档案里点主题与说明开关后列原始存储的键：改动前只有 `inklab-<hash>-player-1:inklab.theme`/`…:inklab.hints`，改动后多出原始键 `inklab.theme` 且隔离视图里不再有主题，`inklab.hints` 仍在隔离视图里（与 Q-009 的现状一致）。
- 变异验证：11 个（键值改了、首帧脚本读另一个键、`prefs.js`/`device.js` 重新写字面量、主题写回隔离存储、所有偏好都走原始存储、控制台分组也顺手迁走、路由错了键、`installPlayerStorage` 不交句柄/交出隔离视图/交出假句柄）全部被抓住——其中「所有偏好都走原始存储」和「控制台分组也顺手迁走」一开始存活，是独立复审指出源码守卫只认「出现过 `hostLocalStorage`」，收紧成必须是「主题键 ? 原始存储 : 隔离视图」的形状后被抓。
- 独立复审（只读、真浏览器复跑探针、在拷贝上做变异）：无阻塞项。缺陷与修复双向核实；全仓库没有路径依赖「主题在隔离视图里」（多玩家页、真机页并排 iframe、e2e 驱动都查过）；`state.playerStorage` 在模拟器页必有值（`entry.js` 装好隔离才 import `inklab.js`）。留作知悉：旧隔离值不迁移（上面已说明）、`storageFor` 没写可选链（正常路径不会走到 `undefined`）。
- 验证：`npm test` 725 通过（新增 3 个）、`npm run lint` 干净、e2e smoke 通过（`host/` 有改动）。

### B20 · 控制台按能力面板拆开：`console.js` 只做装配（T-027）

- 发现：`wireConsole()` 是一个 465 行的函数，按顺序平铺着十几块互不依赖的接线（相机、蓝牙、传感器、网络、ASR、电池……），每加一个能力就在同一个文件里长出一块（该文件在基线前的 8 次提交几乎都是随新功能往里加：头部拨盘、长按、多玩家网络、IMU……）。三块最大的——相机 80 行、蓝牙 91 行、传感器 105 行（含头部拨盘与工程轨迹库）——各带着私有的局部变量与辅助函数，与别的块只共享两个动作外壳 `guard`/`guardStages`。
- 做法（逐字搬运，不改一行逻辑）：新增 `console-camera.js`、`console-bluetooth.js`、`console-sensors.js`，各导出一个 `wire<面板>Panel()`，函数体就是原来那段代码（缩进也一样）；`guard`/`guardStages` 收进 `console-kit.js` 导出；`console.js` 在原位置各留一行调用，调用顺序与原来的接线顺序一致；544 → 225 行。没拆的：电池（30 行）、ASR、网络、录制等小块——每块十来行、都靠同一组全局刷新函数，单独成文件是文件数比代码多。`stage.js` 的 `bootStage` 与 `device.js` 评估后不拆 → D-016。
- 证据：①逐行多重集对账——旧 `console.js` 的每一行（忽略空行）在新五个文件里原样出现同样次数，差异只有 import、文件头注释（含 `console.js` 新增的第 2 行装配说明）、三个包装函数声明与结尾 `}`、三行调用、两处 `export`；改完后又把相机、蓝牙两行调用并成相邻，仅少一个空行。②ESLint `no-undef`/`no-unused-vars` 干净（没有漏带或多带的引用）。③求值顺序——从 `host/inklab.js` 出发按 ES 规则（静态 import 深度优先、后序）算出的模块求值顺序，新旧两棵树除新增的 4 个模块外逐项相同，新模块顶层只有 import 与函数声明。④真浏览器对拍（headless Chrome，起 `cap-probe-app`；旧树连跑两次先证明探针本身确定）：94 个元素的事件监听清点（`getEventListeners` + `on*` 句柄 + 初始取值）与 42 步行为——蓝牙 17 步（含模式切换带来的引擎重启、坏/好 trace 文件导入）、传感器 16 步（含深蹲、点头摇头、故障注入、IMU trace 导入）、头部拨盘真实鼠标拖动 1 步、相机 3 步（模式切换、无设备时授权失败）、网络/ASR/电池/TTS 对照——的日志面板增量、徽标、控件状态与证据账逐项相同。
- 守卫：新模块天然落在已有的架构规则里（分层、无环、浏览器侧不碰 Node、孤儿检测、导出有人用）。变异验证：反向 `import` `console.js`（成环）、引 `node:fs`、引 `lib/node`（正确的 `/host/lib/node/…` URL 形式）、删掉 `console.js` 里的面板 import（孤儿）、改导出名（调用方悬空）全部被 `architecture.test.mjs` 抓住；面板 import 留着而调用被删，被 ESLint `no-unused-vars` 抓住（在 `npm run lint` 里，不在 `npm test` 里）。**发现一个缺口**：把 `console-kit.js` 的 `export function guardStages` 去掉 `export`、调用方仍在 `import { guardStages }`，架构测试全绿——`danglingImports` 只查文件在不在、不查命名导入是否真被导出；`host/` 模块在 Node 里导不了（一导入就读 DOM），这类错只有 e2e 才暴露 → T-055。
- 独立复审（只读，在拷贝上复跑全部证据、独立写脚本做变异）：无阻塞项。复核了：按区段逐行比对（相机 80 行、蓝牙 91 行、传感器 105 行、`guard*` 与旧文件逐行相同，`wireSensorsPanel` 仍以 `wireHeadPad();` 开头）；接线顺序与「被搬走的块与留下的块之间没有共享的 `wireConsole` 局部量」；五个文件的命名导入全部真实存在、无残留未用 import（复审自己用脚本核了一遍，因为 `danglingImports` 不查这个，见 T-055）；求值顺序只多 4 个模块、新模块顶层无副作用；新旧两棵树各跑一遍探针，`census`、42 步、拨盘尺寸逐项相同；六类变异（成环、`node:fs`、`lib/node`、删面板 import 与调用、只删调用、去掉 `guardStages` 的 `export`）结果与上面一致，包括 T-055 缺口属实。D-016 的两条论据（`device.js` 的 `controls()` 用一条选择器批量启停各区块按钮；`bootStage` 里 `eventCounts`/`rawDispatch`/能力表贯穿后续步骤）读代码核实。文案级建议已采纳（行数 226 → 225、蓝牙块 91 行、差异清单补上 `console.js` 的第 2 行说明）。留作知悉：探针没触发的被搬路径只有 `bluetooth-trace-open`/`sensor-trace-open`（一行 `$('…-file').click()`，探针直接触发文件框的 `change`）与 `?camera=computer` 直接打开时的 `permissions.query` 回调（`census` 已证明监听句柄一致）。
- 验证：`npm test` 725 通过、`npm run lint` 干净、e2e smoke 通过（`host/` 有改动）。

### B21 · 命名导入必须对得上目标模块的导出（T-055）

- 发现：B20 的变异验证里，把 `console-kit.js` 的 `export function guardStages` 去掉 `export`、调用方仍在 `import { guardStages }`，`architecture.test.mjs` 全绿——`danglingImports` 只查说明符指向的文件在不在，不查名字。这类错的后果是整页起不来（浏览器链接模块是按名字链接的，缺一个名字就是 `SyntaxError`），而 `host/` 下的模块一导入就读 DOM、Node 里装载不了，`npm test` 没有浏览器，只有要引擎与 Chrome 的 e2e smoke 能发现。没有构建步骤的仓库里，并行的 Agent 改导出名、挪导出，这是最容易发生的一类静默回归。ADR-0001 评估过 `eslint-plugin-import`（`import/named`）：要新增依赖、浏览器绝对路径还要额外配置解析，所以沿用自己的模块图。
- 做法：`architecture-rules.mjs` 新增 `missingNamedImports(modules)`：对每条静态 import 与 `export … from` 的边，边上的每个名字（含 `default`）必须在目标模块的对外名字里；对外名字 = 自己的导出 + `export *` 转出的（默认导出不经 `export *` 转出、环里不会死循环）。命名空间 import、目标在仓库外（`node:`、`/app/…`）不查；动态 import 不查（取不到名字得到的是 `undefined` 而非链接错误，且「可选探测」与「写错了」分不开）；两条 `export *` 同名冲突不查（产品代码里没人用 `export *`）；`import d, * as ns` 整条边按命名空间算、不查 `d`（扫描器把这样的边记成 `'*'`；仓库里没有这种写法，为它改扫描器的边结构不值）。`architecture.test.mjs` 在真仓库上跑，`architecture-rules.test.mjs` 用合成小图自测。
- 真仓库现状：457 条命名导入边（按边数，不是按绑定名；名字共 1 021 个）全部对得上，没有存量违规需要清理。
- 验证规则本身：①对拍 Node 真实链接器——25 个合成用例（有/缺、默认、别名、字符串名导出、解构导出、`export *`/`export * as`/`export … from`、环、菱形、本模块导出压过 star、命名空间 import……）逐个让 Node 真的装载一遍，与规则的判定比：24 个一致，报缺的名字逐个核过（没有误报合法名字）；唯一分歧是两条 `export *` 同名冲突（Node 报链接错、规则放过），已在规则注释里写明不查。②变异：规则本身 14 个（默认导出经 `export *` 转出、去掉环终止判断/已访问登记/各层共用的已访问集合、不认 `export *`、动态 import 也查、命名空间 import 也查、目标不在图里也往下查、不查 `export … from`、目标自己的默认导出不算、判断取反、只查每条 import 的第一个名字、只跟第一条 `export *`、空模块不查）一开始只有「只查第一个名字」存活，补一条「缺的名字排第二」后被抓住；复审又提了两个（只跟第一条 `export *`、空模块不查），补「一个模块里两条 `export *`」与「从空模块导入」两个合成用例后同样被抓住，共 14/14；真仓库里 4 个（`guardStages`/`guard` 去掉 `export`、传感器面板导入名拼错、`serve.mjs` 导入名拼错）全部被 `architecture.test.mjs` 抓住，其中第一个正是 B20 漏掉的那种。
- 独立复审（只读，在拷贝上用自己写的对拍与变异复核）：无阻塞项。真仓库 457 条边、`npm test` 727（拷贝里没有 `.git`，`local-state` 一条因此跳过）与 lint 复现；自己另想了二十多个用例对拍 Node 链接器（`export * as default`、多层 barrel、`export { default }` 链、`export var` 多声明、嵌套解构与带默认值的解构、`export { x as default } from`、`import d, * as ns` 等），除已声明不查的两类外一致，其中新发现一类漏报——`import d, * as ns` 且目标没有默认导出（见上，已在规则注释与本条里写明，不改扫描器）；在 `host/`、`lib/`、`lib/node/`、`bin/` 各注入「导出改名/去 `export`/导入名拼错」共 5 处，`architecture.test.mjs` 全部抓住，报告里有「源文件 → 目标文件#名字」足以定位；`exportedNames` 共享已访问集合在菱形 `export *` 下结果是并集、环上能终止。采纳的建议：补「一个模块里两条 `export *`」「从空模块导入」两个合成用例（对应存活的两个变异）。
- 验证：`npm test` 727 通过（新增 2 个）、`npm run lint` 干净；只动了测试与测试支撑，不涉及运行时代码，没跑 e2e。

### B22 · 页面入口的玩家数不合法：回 400 并带原因，不再落进兜底 500（T-056）

- 发现：B21 之后顺手把 `serve.mjs` 的错误出口过了一遍——兜底 catch 把所有没接住的异常记进服务端日志、对客户端只回 `500 internal error`（这是有意的：异常文案里可能带本机路径）。而 `/` 与 `/index.html` 里 `playerCount(url.searchParams.get('players') ?? players)` 会对不合法的查询参数抛「players 必须是 1–6 的整数」，落进的正是这个兜底：`/?players=junk`、`=0`、`=7`、`=1.5`、`=`（空）都是 `500 internal error`，用户看不到原因，调用方也无法区分「我给错了」与「服务坏了」。命令行 `--players` 的非法值在启动时就被同一个函数拒绝，所以服务运行期里的 `players` 缺省值一定合法，只有查询参数会触发。
- 先量全貌，免得只修一处：对真服务打 43 种畸形请求（坏的百分号编码、路径穿越与编码穿越、`/engine/%00`、超长路径与 8 000 字节查询串、PUT/DELETE/POST/OPTIONS/HEAD 打静态路由、各类 `/api/*` 的坏 JSON 与无令牌、`/runtimes/` 下未知 lane……），5xx 只有这两条（`/?players=junk`、`/index.html?players=9`）；`/api/watch` 是长连接 SSE（超时是预期）、`//` 是 `fetch` 自己拒绝的非法 URL，都不是服务端错误。
- 做法：入口处接住校验异常，回 `400 text/plain` 并带上校验函数的原话（`serve.mjs` 内联 7 行，不新增模块或帮助函数——只有这一处）；其余路径一个字节不动。
- 防回归：`serve-manifest.test.mjs` 新增一条——`junk`/`0`/`7`/`1.5`/空串在 `/` 上都是 400 且文案含合法范围 `1–6`，`/index.html?players=9` 同样，`/?players=6`（合法上界）仍是 200。
- 行为不变的证据：改动前（`git archive` 出来的基线树）与改动后各起真服务、打同一批 43 种请求，状态码与前 60 字节正文逐项对照：只有上述两条由 `500 internal error` 变成 `400 players 必须是 1–6 的整数`，其余 41 条相同（唯一的文本差异是每次启动随机的真机会话令牌，本来就不确定）。
- 变异验证：5 个——还原成往外抛（回到 500）、状态码写成 200、不带原因、宽松回落成单人（`Number(…) || 1`）全部被抓住；初值写法的变体是等价变异，如预期存活。
- 评估后不做：给静态路由加 HTTP 方法限制（`PUT /`、`DELETE /app/app.json` 现在也回内容，无任何写入）→ D-017。
- 独立复审（只读、在拷贝上起真服务，与 B23 合并复审）：无阻塞项。非法值 `junk`/`0`/`7`/`1.5`/空串与 `/index.html?players=9` 都是 400 + 原话；`2`、`6`、缺省、`player=1&players=3` 仍 200 且选页不变；`return undefined` 之后外层只是 `handleRequest(…).catch(…)`，不按返回值继续路由，响应已写完不会掉进 404 或二次写头。另自拟约 55 种畸形请求（`%32`、`+2`、`0x2`、`%202`、`6.0`、`01`、`-1`、`NaN`、坏 Host/跨站头、`/runtimes/<不存在>`、`/host/lib/node/…`、`/project-scenarios/…`、无令牌的 `/api/device/*` 等），除修复前的 players 非法值外没有 5xx。留作知悉：`?players=2&players=9` 取第一个 `2`、`6.0`/`01` 按 `Number()` 仍合法，都是 `playerCount` 既有语义，不是本批引入。
- 验证：`npm test` 728 通过（新增 1 个）、`npm run lint` 干净、e2e smoke 通过（`lib/node/serve.mjs` 有改动）。

### B23 · 宿主脚本按 id 取的元素必须在页面 HTML 里（T-057）

- 发现：B21 补上「命名导入对得上导出」之后，沿着同一个问题再找一类「两边靠字符串对上、改了一边不报错」的契约。仓库已有的这类守卫：下拉选项与权威列表（`host-markup`）、URL 参数登记表（`page-params`）、`var(--x)` 与声明（`design-tokens`）。还剩最大的一块没人管：HTML 里 222 个不同的 `id="…"`，产品脚本里 390 处按字面量取元素（`$('x')`、`document.getElementById('x')`、`querySelector('#x')`…）。改了一边，另一边取到 `null`，等那个面板被用到才抛 TypeError；`host/` 在 Node 里装载不了，只有要引擎与 Chrome 的 e2e 走到那条路径才暴露。亲手验证现有守卫的盲区：在 B22 的树上给 `device.js` 加 `$('ghost-id')`、把 `index.html` 的 `#autoreload` 改名，`npm test` 728 个与 `npm run lint` 全绿。
- 先量现状（只读原型）：按页面看——从每张页面的 `<script>` 入口走得到的模块里，`device.html` 169 处、`index.html` 199 处本页取法全部在各自的 HTML 里；`players.html` 的 17 处本页取法都在，另有 5 处接收者不是裸 `document` 的取法：4 处伸进 iframe（`p.window.document.getElementById('autoreload')`、`net-guard`、`sensor-head-nod`、`sensor-head-shake`），指向的是 `index.html` 里的元素——这是页面之间的暗契约，此前只写在 `players.js` 的代码里；1 处是 `event.target.closest('#players')`（`players.html` 自己的）。零存量违规，不需要清理。
- 做法：`module-graph.mjs` 的 `parseModule` 多返回 `elementIds`（字面量 id 与 `foreign` 标记：接收者不是裸 `document`）；取法认 `$('x')`、`<文档>.getElementById('x')`、`querySelector/querySelectorAll/closest/matches` 里的 `#x`（属性选择器里的 `#` 不算；带 `${}` 的动态实参不算）。`architecture-rules.mjs` 新增 `unresolvedElementIds(modules, pages)`：按页面感知——从一张页面的入口走得到的每个模块，本页取法的 id 都要在这张页面的 HTML 里（共享模块在每张引用它的页面上各查一次）；跨文档取法认「任何一张页面有就行」。`architecture.test.mjs` 的 `htmlEntries()` 升级成 `htmlPages()`（入口 + HTML 里的 id，先剥掉 HTML 注释，免得注释里的 `<script>`/`id=` 被当真），孤儿模块规则与新规则共用它，没有并存的旧版。
- 盲区（写在规则注释里）：动态 id、`#id` 以外的选择器部分（类名、属性）、CSS 里的 `#id` 选择器与 HTML 里的 `for=`/`aria-labelledby`/`href="#x"`（另一类漂移，不在这条里）；脚本自己造出来的 id（`el.id = 'x'`、innerHTML 里的 `id="x"`）会被当成缺失报出来——现在没有这种写法，真有了再给规则加一份登记。
- 验证规则本身：扫描器 17 个变异（`$`/`getElementById`/四个选择器方法各自不认、无插值模板不认、带插值模板也收、非字符串字面量也收、计算属性也认、`foreign` 恒真/恒假/`$` 标成 foreign、属性选择器不剥、只取选择器里第一个 id、id 里连字符断开、不收集）全部被 `module-graph.test.mjs` 抓住（一开始 `callee.computed` 的守卫是等价变异——字符串字面量属性本来就没有 `.name`——补了 `document[getElementById]('weird')`（变量名恰好叫这个）才算有意义）；规则 9 个（跨文档按本页查/不查、不分页面按并集、不按可达性、只查第一张页面、并集只含第一张页面、违规不带页面、不排序、跨文档的不收）全部被 `architecture-rules.test.mjs` 抓住；真仓库 7 个（`index.html` 改三个 id、`device.html` 改一个、`device.js` 多取一个不存在的 id 与一个选择器 id、`players.js` 的跨文档取法写错）全部被 `architecture.test.mjs` 抓住，其中改 `#autoreload` 正是上面那个旧守卫的盲区。
- 独立复审（只读、在拷贝上复跑）：无阻塞项。`npm test` 731（拷贝里没有 `.git`，`local-state` 一条跳过）、lint 干净；用不同的方法独立复算——HTML 里的 id 用标签级解析对拍三张页面（89/121/14，与 `htmlPages` 零差异），脚本取法数字（222 / 390 / 18 个文件 / 5 处 foreign / 169 / 199 / 17+5）与上面完全一致；`htmlEntries` 与 `htmlPages` 在真仓库上给出的入口多重集相同（8 个）；在拷贝上另做的变异全部被抓住：`device.html` 首个 id 改名、`#autoreload`/`#net-guard` 改名（含 `players.js` 的跨文档取法）、`dom.js` 里加一个只在模拟器页存在的 id 取法（只报 `index.html`，`device.html` 不引它，证明页面感知生效）、`players.js` 跨文档 id 写错、`players.html` 入口换成 `device.js`（报出一大批真机页专有的 id）、`scenarios/*.mjs` 里加取法（从 `index.html` 可达，被抓）；游离的 `host/` 模块（无人引用）里的 `$('ghost')` 不归本规则管，由孤儿模块规则抓，合理。提了几点盲区，均属已写明或非本批引入：`:not(#x)` 里的 id 同样要求存在、HTML 里没加引号的 `id=foo` 抽不到（现在没有这种写法）、自定义 `byId` 之类的辅助函数不认。
- 验证：`npm test` 731 通过（新增 3 个）、`npm run lint` 干净；只动了测试与测试支撑，不涉及运行时代码，没跑 e2e。

### B24 · 每个产品模块以一段职责说明开头（T-058）

- 发现：「每个核心模块有清晰的职责」此前只靠约定。逐个看产品模块的开头：111 个里 98 个以一段说明开头（`// 文件名 — 它负责什么`，中英文都有，没有一条是无意义的占位），13 个直接以 `import` 开头——`host/{device,entry,players,workbench-modes}.js`、`lib/node/{app-config,device-e2e,device-mirror,device-service}.mjs` 与 5 个命令行薄壳。缺的恰是改得最勤的文件（基线前的 34 次提交里 `device.js` 被改 10 次、`device-service.mjs` 8 次），打开它们先看到的是一排 import。地图里的「领域与权威实现」表能回答「谁负责什么」，但它是全局的、会漂移；写在文件头的说明跟着代码走。
- 做法：规则 `modulesWithoutHeader`（`architecture-rules.mjs`）——产品模块（排除测试、示例工程、仓库根配置）文件开头（可选的 shebang 之后）必须是一段注释；`parseModule` 多返回 `hasHeader`。只认「有没有」，写得好不好是评审的事；放在 `import` 之后的说明不算。13 个文件各补 1–2 行：页面脚本与真机层的说明逐条对着代码核过（`device.js` 的 `api()` 确实打 `/api/device/*`、`entry.js` 确实是 `index.html` 唯一加载 `inklab.js` 的路径、`players.js` 的 `Proxy` 确实把 facade 之外的成员落到第一个玩家、`device-mirror.mjs` 的 `transport` 字段写的就是 `ADB H.264 → ffmpeg JPEG → local event stream`）；命令行薄壳只写指针（实现在哪、用法文本在 `cli-meta.mjs`），不重述用法，免得与 `USAGE` 形成第二份出处。`app-config.mjs` 里原来就有一段字段说明（在 import 之后），新加一行头注释指向它。
- 行为不变的证据：改动是 20 行纯注释新增、0 行删除（`git diff --numstat` 核过，新增行里没有一条不以 `//` 开头）；`bin/*` 保持可执行位与 shebang 在第 1 行。
- 验证规则本身：新规则对 B23 提交的那棵树报出恰好这 13 个文件，对补完后的树报 0；变异 14 个（不认 shebang、只认 `//`、只认 `/*`、不锚定开头、开头不许有空白、空文件也算有、测试与示例也管、仓库根配置也管、判断取反、不排序、bin 不管，以及从 `host/device.js`、`bin/inklab.mjs`、`device-service.mjs` 各去掉说明）全部被抓住。
- 验证：`npm test` 733 通过（新增 2 个）、`npm run lint` 干净、e2e smoke 通过（`host/` 与 `lib/node/` 有改动，虽然只是注释）。

### B25 · 能力层收字节只留一份：`copyBytes`（T-059）

- 发现：`media.mjs` 与 `bluetooth.mjs` 各有一个私有 `toBytes(value)`——把 `Uint8Array`/`ArrayBuffer`/任意视图/0–255 整数数组收成 `Uint8Array`，认不出就抛 `TypeError`，分支顺序相同，文案各以「照片字节」「蓝牙特征值」开头。两份只差一点：media 那份对前三类形态做别名（不拷贝），bluetooth 那份总是拷贝。查调用方后这点差别是偶然的而不是语义：media 的 `takePhoto` 出口本来就 `entry.bytes.slice()`，没挡住的是**入口**——`loadPhoto` 存的是调用方给的缓冲区本身，调用方之后一改，库里的照片跟着变（旧树上实测：装载 `[1,2,3]` 后 `fill(9)`，拍出 `[9,9,9]`）；Node 里装载 `Buffer` 时 `Buffer#slice` 是 subarray，`takePhoto` 交出的 `data` 还与库里存的共享内存。起初把它记进放弃清单（以为「语义不同、合并要带选项」），细看出口才改判。
- 做法：新增 `lib/caps/bytes.mjs`，只导出 `copyBytes(value, what)`——总是拷贝成独立的、从自己缓冲区头开始的 `Uint8Array`，认不出就抛，文案是 `${what}必须是 Uint8Array / ArrayBuffer / TypedArray / 0-255 数组`。`media.mjs` 的 `loadPhoto` 改调 `copyBytes(raw, '照片字节')`；`bluetooth.mjs` 留一行 `const toBytes = (value) => copyBytes(value, '蓝牙特征值')`，让 8 个既有调用点不动（把名字写在 8 处调用里是 8 份魔法字符串）。两份旧实现都删了。生产代码净行数持平（+23/−23）：去掉的是一份重复逻辑，加上的是它的说明与文案参数。不放进 `contract.mjs`——那里是 Ink 引擎的能力契约，不是通用工具。
- 行为差异（唯一的、有意的）：装载照片时多拷一份（出口原本就拷）；Node 里装载 `Buffer` 时 `takePhoto().data` 以前是与库共享内存的 `Buffer`，现在是独立的普通 `Uint8Array`（引擎只要求 `Uint8Array`/`ArrayBuffer`/`TypedArray`；浏览器里从来没有 `Buffer`；仓库内除测试外没有代码调用 `loadPhoto`，也没有消费 `data` 的 Buffer 专有 API）。差分探针（同一批输入——`Uint8Array`、`ArrayBuffer`、`Buffer`、带偏移的视图、`Uint16Array`、带偏移的 `DataView`、整数数组、空数组与 6 种非法值，分别走旧树与新树的 media〔装载、拍照〕与 bluetooth〔初始特征值、写入〕）输出共 404 行，只有 `Buffer` → `Uint8Array` 那一行不同；错误文案逐字相同。
- 守卫：`caps-bytes.test.mjs`（8 种形态 → 内容相同的普通 `Uint8Array`、来源与拷贝互不牵动、11 种非法值 → 文案以调用方给的名字开头；多字节元素的期望值从 `u16.buffer` 取，不依赖字节序）；`caps-media.test.mjs` 新增「装载是拷贝、坏形状装载期抛且一张都不多装」（**在旧树上失败**：改来源后拍出 `[9,9,9]`）；`caps-bluetooth.test.mjs` 新增「定义设备的一方之后改缓冲区不牵动模拟器、坏形状建模拟器时就抛」（旧树上也通过——特征化，钉住接线与文案）。
- 变异验证：`bytes.mjs` 15 个（`Uint8Array`/`ArrayBuffer`/视图各自变成别名、视图忽略偏移/忽略长度、数组不拒负数/大于 255/小数与非数、`every` 换成 `some`、不先判数组、文案丢名字/缩水、数组内容丢、`Uint8Array` 视图拷了整块缓冲区、`ArrayBuffer` 丢首字节）与两个调用点的接线 4 个（media 文案名字变了/不转换不拷贝、bluetooth 文案名字变了/对 `Uint8Array` 别名）——19 个全部被抓住。
- 独立复审（只读、在拷贝上复跑，与 B26 合并）：无阻塞项。`copyBytes` 对 `Buffer`（含池化切片）、带偏移的 `Uint8Array`、`DataView`、空数组与旧 bluetooth 实现逐字节一致；media 侧没有别处依赖「装载后与来源共享内存」或「结果是 `Buffer`」（`entry.bytes` 没有原地改写路径）；bluetooth 的 8 个调用点都经带文案的适配器。留作知悉：没有 `SharedArrayBuffer` 背的视图用例（逻辑与旧 bluetooth 相同，真实场景罕见）。
- 验证：`npm test` 745 通过（新增 12 个：`caps-bytes` 10、media 1、bluetooth 1）、`npm run lint` 干净、e2e smoke 通过（`lib/caps/` 有改动）。

### B26 · 电脑摄像头的两个入口共用一份取流前奏（T-060）

- 发现：`lib/browser-camera.mjs` 的 `requestComputerCameraPermission` 与 `createComputerCameraTakePhoto` 返回的 `takePhoto` 各抄了一遍：检查 `mediaDevices.getUserMedia` 是否存在（`NotSupportedError`）、紧接着在第一次 `await` 之前发起 `getUserMedia({ video: true, audio: false })`，之后各自检查「没有视频轨道」（`NotFoundError`，同一句文案）。取流约束或错误口径要改时得同步改两处。「必须在第一次 await 之前发起」这条约束此前没有任何测试守着——起初据此把这项记进了放弃清单（「没有自动化手段能守」），其实一个「函数一返回就检查 `getUserMedia` 已被调用」的断言就能钉住：任何人在前面夹一个 `await`（或把发起推迟到微任务），调用数就是 0。
- 做法：同文件两个私有函数——`requestCameraStream(mediaDevices)`（检查 + 同步发起，自己不 `await`，返回取流的 promise）与 `videoTracksOf(stream)`（返回视频轨道，没有就抛 `NotFoundError`）；两个入口改成 `await requestCameraStream(…)` 与 `videoTracksOf(stream)`。不新增模块（只有这个文件用，与 `stopStream`、`namedError` 同层）。生产代码 +21/−18（多出来的是两个函数的说明）。
- 行为不变的证据：先补测试再重构——新增 5 个测试在**旧代码**上也全部通过（表征）：两个入口都在被调用的同一个同步片段里发起 `getUserMedia`；不支持时（`null`、缺 `getUserMedia`）都抛 `NotSupportedError`；没有视频轨道时都抛 `NotFoundError`（含残缺的流 `{}`/`null`），已取到的流照样停轨；取流被拒时原样抛出；授权入口回报轨道个数并停掉每条轨道。
- 变异验证：14 个（两个入口各在发起前夹一个 `await`、取流推迟到微任务、不检查支持、支持判断取反、约束连麦克风一起要、空轨道不抛/改文案/改错误名、只留第一条轨道、拍照取第二条轨道、授权入口写死轨道数/不停轨、残缺的流直接崩）全部被抓住——最后一个一开始存活（防御式写法没有用例），补了残缺流的用例后被抓住。
- 独立复审：与 B25 合并（见上）。针对本条：`getUserMedia` 在两个 async 入口里仍在第一次 `await` 之前同步发起；同步 `throw`（不支持）仍表现为 rejected promise；`videoTracksOf` 在流为 `null`/残缺/空数组上与旧写法一致。留作知悉：`getVideoTracks()` 返回 `[undefined]`（真实浏览器不会出现）时，旧 `takePhoto` 有 `if (!track)` 兜底，新写法只看个数、不查首项。
- 验证：`npm test` 750 通过（新增 5 个）、`npm run lint` 干净、e2e smoke 通过（`lib/` 有改动）。

### B27 · 轨迹引用的文法只留一份：`parseTraceRef`（T-061）

- 发现：B26 之后用一个 token 级的克隆扫描过了一遍剩下的重复（产品代码 113 个文件，标识符与字面量抽象掉、窗口 50 个 token，共 76 个克隆区间；脚本在仓库外）。绝大多数是同文件内的重复写法、`import` 块，或已评估过的（D-006 的命令行参数解析循环、D-010 的两个 `*-mode`）；排在前面的几对里，真正是**同一个语义分在浏览器与 Node 两头**的只有一对：轨迹引用「名字」/「名字#段落」，`host/inklab/imu-library.js` 的 `parseRef`（场景里的 `lab.imu`）与 `lib/node/device-imu.mjs` 的 `parseTraceRef`（真机控制面）是同一个文法写了两遍，只差返回的字段名（`id`/`name`）与 Node 侧多一次 `trim()`。轨迹的文件格式早就归 `lib/imu-trace.mjs`（两边都 import 它），引用文法却散在两头。另有两对已评估：`shots.mjs` 与 `e2e-evidence.mjs` 里「基线对比为什么不通过」的 4 行摘要，记为 T-062；`console-bluetooth.js` 与 `console-sensors.js` 的 trace 文件导入前奏只有 5 行、后面的正文完全不同，评估后不做。
- 先补覆盖：`lab.imu` 是场景里公开的 API（`docs/guide.md` 的「传感器与 IMU 轨迹」一节有说明），但没有任何自动化覆盖——`imu-library.js` 导入 `/host/…` URL，Node 里装不了，仓库里也没有场景用它。新增 `fixtures/cap-probe-app` 的 `imu-library` 场景（配一条 6 个样本、段落占中间 40 ms 的 `e2e/traces/guided.json`；段落是整条 100 ms 的真子集，才能区分「按段落放」与「放整条」）：列出、按引用加载、取段落及其标注、按「名字#段落」/选项里的 `segment`/时间截取播放、放整条，找不到轨迹/段落时报错并带上名字。前 9 步**先在旧代码上跑通**，再重构；第 10 步（引用外圈的留白被忽略）钉住下面那处有意的统一，只在新代码上通过。
- 做法：`lib/imu-trace.mjs` 导出 `parseTraceRef(value)`（→ `{ name, segment }`，外圈留白不计，只认第一个 `#`）；`device-imu.mjs` 删掉自己的那份改 import；`imu-library.js` 删掉 `parseRef`、改 import，三处调用点按 `{ name: id }` 取字段。`device-imu.test.mjs` 里夹在别的用例里的一句断言搬进 `imu-trace.test.mjs` 成了独立用例，并补了边界（无 `#`、两端留白、`#` 在末尾/开头、多个 `#`、空串/纯空白/`null`/`undefined`）。不新增模块。
- 行为证据：仓库外的一次性对拍（不是常驻测试）——真浏览器（headless Chrome 配真引擎）里，新旧两棵树各跑同一份探针工程，收集 `lab.imu` 的 21 个入口/参数组合（list、load 带与不带段落、summary、segment 的各种缺失、play 的引用/选项/时间截取/`mode: 'load'`/`rebase`/`sensors` 过滤、各种找不到与空引用）的结果与报错文案逐字对拍，**只有 2 处不同**：引用两端带空白（`' guided#nod '`、`'  guided#nod'`）时，旧代码报「工程里没有轨迹 e2e/traces/ guided.json」，新代码与 Node 侧一致、去掉空白后正常放——这是有意的统一，调用方不会依赖「带空白必须报错」。常驻的 `imu-library` 场景只覆盖其中的 list/load/segment/play 与报错，不含 `summary`、`pose`、`mode: 'load'`、`rebase`、`sensors` 过滤。
- 变异验证（三组，各由不同的常驻测试抓住）：`parseTraceRef` 自己的 7 个（不去留白、`null` 变 `'null'`、按最后一个 `#` 切、`#` 开头当没段落、没有 `#` 时不给 `segment`、段落只取一个字符、名字丢首字符）全部被 `imu-trace.test.mjs` 抓住；真浏览器里每个变异跑一次 `imu-library`——`parseTraceRef` 的 4 个（段落带着 `#`、名字带着 `#`、没有 `#` 时段落等于整串、不去留白）与宿主接线的 7 个（`loadProjectTrace` 与 `pickTrace` 各取错字段、`segment()` 丢段落、引用里的段落被忽略、选项里的段落被忽略、`load` 不解析引用、`pickTrace` 不解析引用）共 11 个全部被场景抓住。
- 独立复审：只读复审在拷贝上跑了 `npm test`、`npm run lint`、`imu-library` 与 `smoke`，并手改 `parseTraceRef`（不拆 `#`）确认场景变红；未发现代码问题，指出三处文档表述——「逐字相同」与「多一次 `trim`」自相矛盾、对拍结果没标明是仓库外的一次性探针、变异验证的归属写得含混，另建议给有意的留白统一补一步场景断言（即第 10 步）——均已改正。
- 验证：`npm test` 751 通过（净新增 1 个：搬进 `imu-trace.test.mjs` 的独立用例）、`npm run lint` 干净；`npm run e2e -- fixtures/cap-probe-app --no-video`：`aiui-017-conformance`、`asr-stream`、`imu-library` 通过，`multiplayer` 需带 `--players 2`（不带时在旧树上同样失败，带上后新旧两棵树都通过）。

### B28 · 基线对比「为什么不通过」只写一次：`summaryReasons`（T-062）

- 发现：B27 的克隆扫描里排在前面的一对：`lib/shots.mjs` 文本摘要的结论行与 `lib/node/e2e-evidence.mjs` 的 `judgeScenario` 各写了一遍「变了 N · 新增 N · 未采 N · 陈旧 N」（只列不为 0 的项），计数都出自同一个 `summarize()`；唯一的差别是 e2e 那份在「新增」后多带一句处理办法。`summarize` 再加一类状态时两处要手工同步。
- 先补覆盖：`judgeScenario` 此前只有一句 `/基线/` 的正则断言，措辞、分隔符、顺序和「新增」后的提示都没人钉。先加了一个逐字断言的用例（四类齐全、只有新增、只有陈旧）：在旧代码上通过，再重构。
- 做法：`lib/shots.mjs` 在 `summarize` 旁导出 `summaryReasons(s, { newNote = '' })`，`newNote` 接在「新增 N」后面；`formatReport` 的结论行与 `judgeScenario` 都改调它，两份各 4 行的旧写法已删；两处输出的原文逐字不变（e2e 的提示经 `newNote` 传入）。`shots.test.mjs` 为它加了单测（顺序、零项不列、`newNote` 只跟在「新增」后、没有新增就不带）。生产代码净 +4 行（新函数含说明比两份旧写法略长，换来的是只剩一处）。
- 行为证据（仓库外的一次性对拍，不是常驻测试）：新旧两棵树对 `formatReport` 与 `judgeScenario` 在 162 种计数组合（变了/新增/未采/陈旧各 0–2 个，再加有无一致项）下的输出逐字对拍，全部相同。
- 变异验证：`summaryReasons` 的 10 个（丢 `newNote`、两项换顺序、`变了`/`陈旧` 恰为 1 时不列、`未采` 取错计数、分隔符变了、说明接错位置、有说明时新增整项消失、结论行没有原因、shots 的结论误带 e2e 的说明）与 `judgeScenario` 侧的 4 个（不传说明、说明文案变了、原因丢了、条件反了）共 14 个全部被抓住。
- 验证：`npm test` 753 通过（净新增 2 个：`judgeScenario` 的措辞与 `summaryReasons`）、`npm run lint` 干净。

### B29 · AIUI 运行时日志的字段文法只留一份：`parseAiuiEvent`（T-063）

- 发现：换了一种扫法——找「在多个产品模块里同名定义」的函数（B27 的克隆扫描只抓得到逐 token 相似的）。同名的 45 个名字里绝大多数是不同语义（`stop`/`start`/`emit`/`schedule` 各有各的时钟与状态，`$` 在 D-015 评估过，`pad`/`round`/`namedError`/`esc`/`assertSensor` 长得像但约定各不相同，评估后不合并，结论记入 backlog 的 D 条目），真正是同一个语义的是 `field`：`device-logs.mjs` 的 `parseLogLine`（日志面板摘要）与 `device-agent.mjs` 的 `parseAiuiLine`（打开核验）各带一个一模一样的 `field(name)` 正则闭包（`(?:^|\s)name=([^\s]+)`），解析同一种眼镜日志行，各自点名要哪几个字段；两个闭包只差一个吃消息正文、一个吃整行，以及缺失时返回 `undefined` 还是 `null`。
- 先补覆盖：此前只有一个典型行的用例（含 `error_code=NONE` 不列）；字段名整词边界（`xevent=` 不是 `event`、`return_reason` 不是 `reason`）、错误码非 `NONE`、`return_reason`/`reason`、字段顺序、缺字段为 `null`、行首不是时间记 0、没有 `event` 丢掉都没人钉，`parseAiuiLine` 更是只经 `presentedSince` 等间接走到。先加两个用例，在旧代码上通过，再重构。
- 做法：`device-logs.mjs`（本来就是「眼镜上和 AIUI 应用有关的日志」的所有者）导出 `parseAiuiEvent(message)`：一次取出 `event`、`agentId`、`traceId`、`surface`、`toState`、`outcome`、`errorCode`、`returnReason`、`reason`，没有 `event` 返回 `null`；`parseLogLine` 与 `device-agent.mjs` 的 `parseAiuiLine` 都改读它，两份正则闭包已删，`device-agent.mjs` 因此新增一条对 `device-logs.mjs` 的 import（无环，架构规则通过）。`parseAiuiLine` 的返回字段保持原样（不带 `errorCode` 等）。生产代码净 +13 行——共享解析器要列全两边用到的字段，比两个小闭包长，换来的是字段文法与「`snake_case` 键名 → 字段名」的映射只在一处。
- 行为证据（仓库外的一次性对拍，不是常驻测试）：新旧两棵树对 6000 行按固定种子生成的日志行（随机的字段子集与顺序、键名含 `xevent`/`event_`/`Event`/`reason_x` 之类近似名、值含空串/引号/`=`/逗号/非 ASCII 字母、前缀含正常 logcat 行与各种残缺前缀）逐行对拍 `parseLogLine` 与 `parseAiuiLine` 的结果，全部相同（`parseLogLine` 有 1121 行产出非空结果，`parseAiuiLine` 有 4552 行）。
- 变异验证：`device-logs.mjs` 的 10 个（字段名不要求整词、`agent_id` 键名写错、`surface` 与 `to_state` 互换、缺字段变 `undefined`、错误码 `NONE` 也列、`return_reason` 读成 `reason`、没有 `event` 也不丢、摘要里 `reason` 与 `return_reason` 换顺序、日志面板不丢没有 `event` 的行、`outcome` 读成 `error_code`）全部被抓住；`device-agent.mjs` 的 5 个里 4 个被抓住，剩下的一个是等价变异（把 `String(line).trim()` 里的 `trim` 去掉：`Number.parseFloat` 自己就忽略前导空白，原有的 `trim` 是多余的，本批不碰）。
- 验证：`npm test` 755 通过（净新增 2 个）、`npm run lint` 干净。

### B30 · 事件流（SSE）的写法只留一份：`lib/node/sse.mjs`（T-064）

- 发现：本机服务向浏览器推事件流的三个端点——热重载 `serve-watch.mjs`、真机投屏 `device-mirror.mjs`、真机日志 `device-logs.mjs`——各写一份 `200` + `text/event-stream; charset=utf-8` 的响应头（`cache-control: no-store`、`connection: keep-alive`，只有投屏多一个 `x-accel-buffering: no`），各自拼 `event: …\ndata: JSON\n\n` 消息帧（日志 3 处、热重载 2 处、投屏 1 处，共 6 处），热重载另有一条 `: keepalive` 心跳注释。`lib/caps/net.mjs` 里两处 `text/event-stream` 是判断响应是不是事件流（读，不是写），不在此列。
- 先补覆盖（都先在旧代码上通过，再重构）：此前日志订阅的响应头、hello 帧、回放与断线摘除没有任何用例钉住（`device-wifi`/`device-service` 的用例只是顺带订阅），投屏的用例只看「有 `event: frame` 开头的消息」，热重载只断言了 `content-type` 与 `cache-control`、心跳从没被钉过。新增：日志订阅的头与逐字节的 hello/回放/推送/断线后不再推，以及只回放缓冲里最近 200 条；投屏订阅的头（含 `x-accel-buffering`）、state 事件与 snapshot 一致、frame 事件的形状，以及连接已断（`destroyed`/`writableEnded`）与慢客户端积压（`writableLength` 超 512 KiB）时不写、恢复后照常写；热重载的头、hello 帧的字节、25 秒一条注释帧的心跳（用 `node:test` 的 `mock.timers` 推进）与断线后心跳停掉，以及写失败的页面被摘掉、下一批只推给还连着的。
- 做法：新增 `lib/node/sse.mjs`，导出 `openEventStream(res, extraHeaders)`（200 + 事件流响应头，额外的头排在后面）、`sseFrame(value, event)`（值一律 `JSON.stringify`，带事件名是命名事件）、`sseComment(text)`（注释帧）；三个端点的响应头、6 处消息帧与心跳全部改用它，旧写法已删。订阅集合、断线摘除、心跳间隔、慢客户端丢帧仍留在各自的端点（它们不是同一件事）。Deletion Test：删掉这一层，三份响应头与 6 处帧格式回到三个文件里。生产代码净 +21 行（新模块 23 行含说明，三个端点合计净 −2 行）。
- 防回归：ESLint 同一条 `no-restricted-syntax` 里加「`content-type` 键配 `text/event-stream` 开头的值」，只有 `sse.mjs` 豁免（`lib/caps/net.mjs` 的两处读取是 `.includes(…)` 的参数，不命中）。和同一条规则里的其他守卫一样，它是「别再抄一份」的提示而不是安全边界：`res.setHeader`、大小写不同的键、拼出来的值不命中；在 `lib/node` 里放一个手写事件流头的临时文件确认会红、同文件里的 `application/json` 头不报，随后删掉。`sse.test.mjs` 钉三个函数的字节：头与顺序、命名与默认事件、值里的换行被转义（一帧只有结尾一个空行）、注释帧。
- 行为证据：同一批断言（响应头、各帧字节、心跳、回放条数、写失败与背压的守卫）在旧树（`git archive` 出的 `ecd9f0c`）与新树上都通过；另有仓库外的一次性对拍（不是常驻测试）：新旧两棵树各起一个真服务，读 `/api/watch` 的原始响应——状态码、响应头、hello 帧、一条真实文件变化触发的 change 帧——逐字相同。`npm run e2e -- fixtures/cap-probe-app --scenario smoke --no-video` 通过（页面的热重载连接走新写法）。
- 变异验证（共 33 个，32 个被抓住）：`sse.mjs` 的 12 个（头少 charset、缓存头改了、少 keep-alive、状态码不是 200、额外的头被丢、额外的头排到前面、命名事件丢事件名、默认帧带 `event: message`、值不再序列化、消息帧少一个空行、注释帧少一个空行、注释帧冒号后少空格）全部被 `sse.test.mjs` 抓住——其中「额外的头排到前面」与「注释帧冒号后少空格」在 HTTP/SSE 语义上等价，常驻测试按逐字节钉死，所以也算抓住；日志端点的 7 个（订阅没开流、hello 改名、hello 丢事件名、回放的条目被当成命名事件、回放条数 200→100、新条目被当成命名事件、推的不是带 `seq` 的条目）与投屏的 6 个（不再让反代别缓冲、没开流、事件名与值颠倒、丢事件名、去掉连接已断的守卫、去掉慢客户端积压的守卫）全部抓住；热重载的 8 个（没开流、hello 改名、hello 丢事件名、change 丢事件名、change 改名、写失败不摘掉客户端、心跳变成真消息、`files` 不再截断）里 7 个被抓住。第一轮跑出 4 个存活——回放条数、连接已断的守卫、写失败不摘客户端、`files` 的截断——都是我改到的那几行里没人钉的既有行为：前三个补了上面的用例，重跑抓住；剩下 `change` 帧里 `files` 只带前 20 个（`count` 是全数）的截断没补：要真起文件监听、一批改 21 个以上文件才能触发，时序依赖大，测试稳定性的代价高于收益，迁移前后行为不变。
- 验证：`npm test` 763 通过（净新增 8 个：`sse.test.mjs` 3 个，日志订阅 2 个，投屏订阅 1 个，热重载 2 个）、`npm run lint` 干净。

### B31 · 其余评估结论入账：T-046 放弃、T-050 转待确认、D-018～D-028

- 缘起：任务池里最后两条 `todo`（T-046、T-050）和历次扫描里「评估后不做」的结论还没有成文——没记下来的结论会被后来者（尤其是并行的 Agent）反复重评一遍。本批只改文档，不动代码。
- 入账：T-046（一条规则一个出处）放弃，理由是 B02 之后规则的机器可读出处只有一处，散文里剩下的是摘要（D-018）；T-050（`/engine/*` 旧别名路由）转待确认 Q-010——本仓库与同级 13 个 `aiui-*` 目录里都没有调用方，但 `aiui-suite/inklab/docs/` 的路由表把它写成了对外路由；D-019～D-028 记下十项评估后不做的合并或拆分：两个同名 `act`、十来处 `JSON.parse(readFile)`、五个命令行入口的错误处理、文件行数上限与两个大能力模拟器、`lib/node` 分子目录、`lifecycle.start()` 的拆分、统一日志抽象、两个控制台面板的 trace 导入前奏、工程 `e2e/*` 目录布局的集中、同名小工具（`namedError`/`round`/`pad`/`esc`/`assertSensor`）。每条都写了「为什么合并反而更复杂」，防止重评。
- 核对：每条陈述（行数、提交次数、调用点、测试名）在写入前都对当前仓库用命令核过，数字以当前树为准（例如 `bluetooth.mjs` 经 B25 已从 852 行降到 844 行）。核对中纠正了草稿里的三处不准确：同级仓库里 `/engine/` 的命中除 `aiui-suite/inklab` 之外都是别的含义（`store/engine/nlu`、`.cache/engine/runtimes`）；`lifecycle.js` 基线前 8 次提交并非都是「给流水线新增一步」，改成实测的改动行数（除创建那次外各 2–35 行）；两个大能力模拟器并非「只有一个 `create…` 入口」，改成实际结构（工厂之前各有约 280 行纯函数）。
- 独立复核（只读）后又纠正四处：`lib/node` 的文件数口径写成「41 个 `.mjs`，外加 `device-ocr.swift`」；T-050 里「`docs/` 也没写」收窄成「面向用户的 README 与 `docs/guide.md` 没写」（ADR-0003 与任务池提到了它）；D-018 里指向 `docs/architecture/` 的入口在 AGENTS.md 的「Context pointers」而不在 CONTRIBUTING；D-020 的 `cli-meta` 回落补上了真正依赖它的三份测试（`bin`、`engine-discovery`、`fetch-engine`，都把 `bin/`、`lib/` 拷到没有 `package.json` 的临时目录里跑）。复核提出的另一条（「`recording.mjs` 不存在」）经核对不成立——`lib/recording.mjs` 第 50 行就是那个两位补零的 `pad`，只是把路径写全了。
- 验证：`npm test` 763 通过、`npm run lint` 干净（本批只有文档变化）。

### B32 · 一次性的文本 / JSON 回复只留一份：`lib/node/reply.mjs`（T-065）

- 发现：本机服务一次性的文本回复各写各的——`text/plain; charset=utf-8` 的响应头在 `serve-static.mjs`（`deny`、`sendFile` 与 `sendBody` 的 404）、`serve.mjs`（400、404、500）、`serve-llm.mjs`（503、502，带 CORS 头）手写了 8 处，`serve-static.mjs` 里另有 5 处只写状态码、连类型都不声明的 404/403；JSON 回复有两份实现：`serve-static.sendJson`（只有 `serve.mjs` 一个调用方）与 `device-http.mjs` 的局部 `json`（15 个调用点）。顺手发现 `serveFiles` 里「前缀对应的根目录不存在就 404」是死代码：`loadRuntimeRegistry` 在没有可用 lane 时直接不起服务，默认 lane 也只从可用的里选（`resolveRuntimeId` 只认传入清单里的 id），`/engine/` 的根一定存在，另外三个前缀的根是常量；用只在清单里列一个没缓存的 lane 的沙箱实测，服务起不来（「还没取任何运行时」）。
- 先补覆盖（都先在旧代码上通过，再迁移）：此前只有个别回复的响应体被钉过，响应头几乎没人看。新增三类真服务用例——每一处文本回复的状态码、`content-type`、响应体（非本机 Host、跨站、转发路由的 Origin、玩家数不合法、四种 404、lane 不存在、三种路径越界、`lib/node/` 不下发）；LLM 转发答不了时的 503 与 502（有 Origin 带 CORS 头，没有就不带）；响应头已经发出去之后出错（假上游先回 200 与一段流再掐连接）——状态码改不了，只能补一句收尾，这条是 `serve.mjs` 兜底处理里「头已发出」那个分支唯一的外部可达路径（实测当前行为是已转发的部分原样保留、末尾补 `internal error`，用例按它钉死）；以及真机 HTTP 面成功与各类错误（200/400/403/404/405/409）的 JSON 头都是 `application/json; charset=utf-8` 与 `no-store`。
- 做法：`sse.mjs` 改名为 `reply.mjs`（`git mv`），在它里面加 `sendText(res, text, status, extraHeaders)`、`sendJson(res, value, status = 200)` 与从 `serve-static.mjs` 搬来的 `deny`；迁移全部调用方并删除旧写法：`serve-static.mjs`（删 `deny`、`sendJson`，6 处文本回复改用 `sendText`，删死分支）、`serve.mjs`（400、404、500 与 manifest）、`serve-llm.mjs`（503、502，CORS 头作为第四个参数）、`device-http.mjs`（删局部 `json`，15 个调用点按「值在前、状态码在后」的参数顺序改写）、三个事件流端点只改 import。`deny` 搬家的理由：`serve-static.mjs` 自己的头注写明入口校验不归它管，`serve-llm.mjs` 却要为一个 403 去 import 文件路由。`serve.mjs` 兜底处理的两个分支保持原语义（头没发：`sendText(500)`；头已发出且没结束：`res.end('internal error')`）。Deletion Test：删掉这一层，13 处文本回复与两份 JSON 写法回到四个文件里。生产代码净 +5 行（`lib/` 下 +80 −75；新模块 43 行含说明，替换了 23 行的 `sse.mjs`，其余文件合计净 −15）。
- **有意的行为变化只有一类**：原先 4 处不声明类型的 404/403——`/runtimes/` 下 lane 不存在与路径越界、`/host/` `/scenarios/` `/engine/` 前缀的路径越界、`lib/node/` 不下发——现在带 `text/plain; charset=utf-8`。响应体本来就是文本，没有调用方依赖「没有类型」。
- 防回归：ESLint 同一条 `no-restricted-syntax` 里的 B30 守卫放宽成「`content-type` 键（不分大小写）配 `text/event-stream`、`text/plain` 开头或 `application/json; charset` 开头的值」，只有 `reply.mjs` 豁免。在 `lib/node` 与 `host` 里放临时文件实测：手写 `text/plain; charset=utf-8`、大写键的 `Content-Type: application/json; charset=utf-8`、`text/event-stream`、不带 charset 的 `text/plain` 都红；`content-type` 取自变量或 `||` 表达式、`MIME` 表里以扩展名为键的条目、不带 charset 的 `application/json`（`host/device.js` 里 `fetch` 的请求头）都不报，随后删掉。它仍是「别再抄一份」的提示不是安全边界（`res.setHeader('content-type', …)` 不命中）。`reply.test.mjs`（原 `sse.test.mjs`）新增 3 个用例钉 `sendText`、`sendJson`、`deny` 的头、顺序、缺省状态码与响应体。
- 行为证据：同一批真服务断言在旧树（`git archive` 出的 `b060d96`）与新树上都通过，只有「四处裸回复」那条按有意变化改了期望；另有仓库外的一次性对拍（不是常驻测试）：新旧两棵树各起一个真服务，打 215 个请求（路由表里各前缀与越界、各 HTTP 方法、非本机 Host、跨站、真机 HTTP 面、LLM 转发的已配置/没配置/上游连不上/中途断流、有无 Origin）——状态码与响应体全部逐字相同，响应头只在 13 个请求上不同，且全是上面那处有意变化（另有 8 条只是随机端口出现在 CORS 头里，对拍脚本没抹掉）。`npm run e2e -- fixtures/cap-probe-app --scenario smoke` 通过（真浏览器经新写法取页面、脚本与引擎）。
- 变异验证（共 48 个，全部抓住）：`reply.mjs` 10 个（文本头少 charset、额外的头排到前面或被丢、响应体丢了、JSON 缺省状态码、不缓存头、JSON 少 charset、不序列化、`deny` 的前缀与状态码）、`serve-static.mjs` 10 个（`sendFile`/`sendBody`/lane 不存在/两种路径越界/`lib/node` 的状态码与响应体）、`serve.mjs` 10 个（玩家数 400 的状态码与原因、兜底 404、兜底 500 的状态码与内部细节外泄、头已发出时不补收尾文字、直接掐连接、不检查 `headersSent`、Host 校验的原因名）、`serve-llm.mjs` 7 个（503/502 的状态码、响应体、CORS 头，Origin 校验的原因名）、`device-http.mjs` 12 个（各条 403/404/405 与 201 的状态码、不认服务抛的 `statusCode`、连接已销毁也照写）。第一轮存活 1 个、只被第二梯队抓住 1 个：`device-http.mjs` 里「连接已销毁就不再写」的守卫（我改到的那一行里没人钉的既有行为）与录像上传的 201（只有 `device-service.test.mjs` 看）——补了「出错时连接已经断了」与 JSON 表里的录像上传两个用例，重跑 12/12 抓住。
- 独立复核（只读，在 `rsync` 出的副本里跑）：结论可以提交，没有必须修的。它另外确认了：500 兜底从「两个独立 `if`」改成「`if` / `else if`」在 `(headersSent, writableEnded)` 的所有合法组合下等价（`writableEnded` 为真时 `headersSent` 必为真）；死分支只在 `serveFiles` 被绕过 `loadRuntimeRegistry` 的调用方使用时才可能出现，现在 `serveFiles` 只有 `serve.mjs` 一个调用方；「响应头已发出后出错」的用例在副本里连跑 20 次稳定；`lib/` 里没有其他手写的一次性文本 / JSON 回复。复核提了两处措辞（`serve-static.mjs` 是 6 处不是 5 处改用 `sendText`；「只有一处」应是「一类」）已改。它建议的在 `loadRuntimeRegistry` 里加 `roots.has(defaultId)` 断言没有采纳——断言一个由上面几行构造保证的不变式只是多一行永远不触发的代码，真被破坏时 `safeJoin(undefined, …)` 会抛错、回 500，同样是响亮的失败。
- 验证：`npm test` 771 通过（净新增 8 个：`reply.test.mjs` 3 个，`serve-security.test.mjs` 3 个，`device-http.test.mjs` 2 个）、`npm run lint` 干净。

### B33 · Android 键码表与亮屏键只留一份：`keyeventArgs()` / `keyeventCommand()`（T-066）

- 发现：「按一个 Android 键」的键码有两张表——`device-service.mjs` 的 `ADB_KEYS`（七个键名 → 键码字符串，同时当 `key` 命令的名字校验表）与 `device-input.mjs` 的 `KEYEVENT_FALLBACK`（没有触控板档案时每个手势退回哪个键，`66/4/22/21` 与前一张表重复），而 `224`（`KEYCODE_WAKEUP`，亮屏）手写了 7 处：两张表各一项、亮屏前缀脚本 `WAKE`、wake 手势、推到真机与打开已装智能体前的两句 `adbShell`、投屏保活的 argv。其中 `KEYEVENT_FALLBACK.wake` 是死项：`gestureScript` 在走到退回表之前，`gesture === 'wake'` 就已经 return（独立复核也核过这个顺序）。命令的拼法也各写各的（一条字符串、一个 argv 数组、一个模板）。同文件里 `TOUCHPAD_PROFILES[].codes` 是另一套东西（Linux 扫描码，不是 `KeyEvent` 码），评估后不合并，记为 D-029。
- 先补覆盖（都先在旧代码上通过，再迁移；新增的断言在旧树上也都通过）：没有触控板档案时（`null`，或有档案但没有设备节点）`tap`/`double-tap`/`forward`/`backward` 各自退回的键码 66/4/22/21 与逐字的亮屏前缀、`wake: false` 去掉前缀、`wake` 手势不带前缀；推到真机与打开已装智能体各恰好一次亮屏、且在打开之前（此前没人钉）；`key` 命令七个键名各自的精确 argv，与 `toString`、`__proto__`、`power`、`long-press`（复核后又补了空串、数字、`null`、`undefined`）被拒；投屏保活：起投屏立刻一次亮屏键、之后每 8 秒一次（注入的 `setTimer`，不等真时间）、`keepAwake: false` 一次都不发、输入通道被占着不插亮屏键且释放后下一次照常发（`fixture(options)` 把选项在默认的 `spawnProcess/execute/setTimer/clearTimer` 之后展开，只有这一条用例传了 `inputBusy`）。
- 做法：`device-input.mjs` 里只留一张 `KEYCODES`（键名 → 数值）与一张 `FALLBACK_KEY`（手势 → 键名），导出 `keyeventArgs(name)`（给 `adb shell` 的 argv，数值在这里才转成字符串）与 `keyeventCommand(name)`（设备端的一条命令，用空格拼）；`WAKE` 前缀、wake 手势、退回分支、`device-service.mjs` 的 `key` 命令与两句 `adbShell`、`device-mirror.mjs` 的保活全部改用它们，`ADB_KEYS` 与 `KEYEVENT_FALLBACK`（含死项）删除；`key` 命令的名字校验改用 `Object.hasOwn(KEY_TO_GESTURE, name)`——`KEY_TO_GESTURE` 的键就是旧 `ADB_KEYS` 的七个键，用例钉着「每个键都有键码」。`device-mirror.mjs` 新增对 `device-input.mjs` 的导入（同层，无环）。Deletion Test：删掉这两个函数，键码表与 `input keyevent` 的拼法回到三个文件里。**没有行为变化**。
- 防回归：ESLint 同一条 `no-restricted-syntax` 里加三个选择器——含 `input keyevent` 后跟空格或结尾的字符串字面量、模板字面量的静态片段，以及数组里相邻的 `'input'`、`'keyevent'` 两项；`device-input.mjs` 进该规则块的 `ignores`（它不含块里其他守卫要拦的模式，复核也核过）。在 `lib/node` 放临时文件实测：整条命令、内嵌在脚本里的 `…; input keyevent 66`、带 `${}` 的模板、argv 数组都红；`'keyevent'` 这个通道名、`touchpad ? … : 'keyevent'`、`'input', 'tap', …` 的 argv、`device-info.mjs` 与 `device-service.mjs` 里写给用户看的「`input keyevent（…`」文案（keyevent 后面是全角括号）都不报，随后删掉。它仍是「别再抄一份」的提示不是安全边界：拼接（`'input ' + 'keyevent 224'`）绕得过。
- 行为证据：仓库外的一次性对拍（不是常驻测试）：新旧两棵树（旧树是 `git archive` 出的 `a2a9578`）的 `gestureScript` 在 1817 个参数组合上（有无档案 × 各手势含非法名 × 五种设备节点 × `wake` 三值 × 六种 `holdMs`）输出逐字相同，`gestureDurationMs`、`GESTURES`、`KEY_TO_GESTURE`、触控板档案也相同；`key` 命令与两句亮屏的 argv 由上面在新旧两棵树上都通过的用例逐条钉住。`npm run e2e -- fixtures/cap-probe-app --scenario smoke` 通过（这批只动 `lib/node/device-*.mjs`，不在 AGENTS.md 要求跑 e2e 的范围内，仍跑了一遍）。
- 变异验证（共 29 个，28 个被抓住）：`device-input.mjs` 17 个（七个键码各改一位、四个手势的退回键各换一个、argv 不转字符串、命令不用空格拼、亮屏前缀按错键、wake 手势按错键、退回表缺项判断反了、退回分支丢了亮屏前缀）、`device-service.mjs` 7 个（名字校验改成 `in`、所有按键都变亮屏、argv 少展开一层、两处亮屏各自「按错键」与「不亮屏」）全部抓住；`device-mirror.mjs` 5 个里 4 个（按错键、输入通道被占也插键、间隔 8→9 秒、`keepAwake` 关了还发）被抓住，存活的 1 个是保活 `execute` 的 `timeout: 3000` 改成 4000——这是这批没动过的执行选项，不在本批范围，没有为它扩大 `fixture` 的记录。
- 独立复核（只读，在 `rsync` 出的副本里跑）：结论可以提交，没有必须修的、也没有建议修的。它另外核对了：`Object.keys(ADB_KEYS)` 与 `Object.keys(KEY_TO_GESTURE)` 相同，`toString`、`__proto__`、空串在新旧校验下表现一致；产品树里没有别处手写 Android 键码；`device-mirror → device-input` 没有反向导入、`architecture.test.mjs` 12/12 通过。它提了三个可选项：补空串与非字符串的拒绝用例（已补，新旧树都通过）；ESLint 拼接绕过（属于上面说的固有限制，已写进本条）；`keyeventArgs(name)` 对未知键名不断言（没有采纳——它只有内部调用方，`key` 命令的名字在入口就被校验，其余调用方传常量，「每个键都有键码」用例会在表对不上时变红）。
- 验证：`npm test` 775 通过（净新增 4 个：`device-real` 3 个、`device-mirror` 1 个；`device-service` 的一条用例扩充了断言）、`npm run lint` 干净。

### B34 · 设备序列号与 agentId 的文法各只留一份：`isAdbSerial()`、`AGENT_ID_RE`（T-067）

- 发现：两个文法各有两份。设备序列号 `/^[A-Za-z0-9._:-]{1,128}$/`（连同 `typeof x !== 'string'` 的前置判断）在 `device-service.mjs` 的 `select`（报「无效设备序列号」）与 `device-mirror.mjs` 的 `start`（报 `invalid device serial`）里各写一遍；agentId 的正则在 `device-agent.mjs` 已有导出的 `AGENT_ID_RE`（只在本模块自用），`app-config.mjs` 读配置时把逐字相同的字面量又抄了一份。其余看着像的都是别的概念，评估后不合并：`adb.mjs` 的 `isNetworkSerial`（是不是无线的 host:port）、`runtime-lock.mjs` 的 lane id、`imu-trace.mjs` 的轨迹名、`device-agent.mjs` 里 `.aix` 文件名检查，以及 `device-scenarios.mjs` 里两处场景 id 校验（两处并不等价，记为 D-030）。
- 先补覆盖（都先在旧代码上通过，再迁移）：`device-real` 的 agentId 文法表——读 `inklab.config.json` 与生成调试包（`projectAgent`）对 22 个候选 id（合法的各种形状、id 段 101/102 个字符的边界、缺段、空段、首字符、大写、前后多余字符、带换行、带空格）各自的结论一致且符合预期；`device-service` 的 `select` 序列号表（拒绝：空串、129 个字符、空格、`;`、`$()`、`/`、`%`、中文、换行、数字、`null`、`undefined`、对象；文法合法但清单里没有的报「未连接」，含 128 个字符的边界）；`device-mirror` 的 `start` 同样的表。变异验证第一轮 G10（id 段许大写）存活——表里的大写都出现在首字符，补了「首字符之后的大写」两条（id 段与业务段各一）后抓住。
- 做法：`adb.mjs` 新增 `isAdbSerial(value)`（`typeof` 判断与正则合在一起，放在 `isNetworkSerial` 旁边）；`select` 与投屏 `start` 改成 `if (!isAdbSerial(x)) throw new Error(<原文案>)`，两处文案一个中文一个英文，原样保留。`app-config.mjs` 直接导入 `device-agent.mjs` 的 `AGENT_ID_RE`，删内联正则；`AGENT_ID_RE` 从此有了跨模块的使用者，注释里写明。依赖边 `app-config → device-agent`：无环，层级合规，且 `app-config` 的两个导入方（`serve.mjs`、`device-e2e.mjs`）本来就传递导入 `device-agent`，没有新的加载成本；方向上与 `app-config` 已有的 `IMU_MODES`（取值集合归领域模块）同一种模式，没有另放一个只装一条正则的共享模块（Deletion Test：那个模块删掉，什么也不会变复杂）。**没有行为变化。**
- 防回归：ESLint 同一条 `no-restricted-syntax` 里加两个选择器——正则字面量里含 `0-9._:-` 的（序列号文法；`adb.mjs` 本来就在该规则块的 ignores 里）、以 `^develop` 开头的（agentId 文法）。`AGENT_ID_RE` 的定义行用行级 `eslint-disable-next-line no-restricted-syntax -- …`，仓库里已有两处这种写法（`project-source.mjs`、`e2e.mjs`），没有为一行把 `device-agent.mjs` 整个加进 ignores（那会让这个 400 多行的模块失去其余守卫）。在 `lib/node` 放临时文件实测：两种序列号正则（`{1,128}` 与 `{1,64}`）、两种 `^develop…` 正则都红；`isNetworkSerial` 的 `/^[\w.-]+:\d+$/`、轨迹名的 `/^[a-z0-9][a-z0-9._-]{0,79}$/`、`/^[\w.-]+\.aix$/`、普通的 agentId 字符串都不报，随后删掉。它仍是「别再抄一份」的提示不是安全边界：`new RegExp('…')` 绕得过（复核实测确认）。`npm run lint` 干净，说明行级豁免没有被当作多余的指令报警。另加 `isAdbSerial` 的单元用例。
- 行为证据：仓库外的一次性对拍（不是常驻测试）：新旧两棵树（旧树是 `git archive` 出的 `eccf760`）的四个真入口——`service.select`、`mirror.start`、`readAppConfig`、`projectAgent`——各喂约 1200 个随机与边界输入（序列号 1248 个：拒绝 685、文法合法 562；agentId 1183 个：接受约 700、拒绝约 480），结果类别零差异；复核另跑了 5000 个随机序列号对拍 `isAdbSerial` 与旧的两段式判断，同样零差异，并确认两处旧正则的 `source`/`flags` 与 `AGENT_ID_RE` 逐字相同。新增的前三类用例在旧树上也都通过。`npm run e2e -- fixtures/cap-probe-app --scenario smoke` 通过（`serve.mjs` 经 `app-config` 多了一条导入边，跑一遍确认真服务照常起、页面照常装载）。
- 变异验证（共 35 个，全部抓住）：`adb.mjs` 12 个（不判 `typeof`、上限 127/129、接受空串、去掉冒号/下划线/点/横线、去掉 `^`、去掉 `$`、允许结尾换行、只认小写字母）、`device-service.mjs` 3 个与 `device-mirror.mjs` 3 个（校验取反、不校验、文案换了）、`app-config.mjs` 4 个（取反、读配置不校验、没写 agentId 也报错、文案换了）、`device-agent.mjs` 的 `AGENT_ID_RE` 13 个（id 段上限 99/101、去掉 `^`/`$`、业务段与 id 段各自去掉下划线/横线/点、id 段与业务段许大写、两段首字符不限）。
- 独立复核（只读，在 `rsync` 出的副本里跑）：结论可以提交，没有必须修的、也没有建议修的。它另外核对了：`app-config` 的非字符串 `agentId` 仍被前面的 `typeof`/`trim` 循环拦下；带换行的 id 写进 JSON 再读回仍被拒；全仓没有第三份序列号或 agentId 正则字面量；`device-agent.mjs` 顶层只有常量定义没有副作用。它提了三个可选项：把 `AGENT_ID_RE` 抽到更轻的 `device-agent-id.mjs`（没有采纳——入口本来就都加载 `device-agent`，收益为零，多一个文件）；序列号选择器对任何含 `0-9._:-` 子串的正则都会报（全仓只有 `adb.mjs` 一处，要紧的是别处不要再写）；投屏的拒绝表比 `select` 少几项（已补齐 `$()`、换行、对象）。
- 验证：`npm test` 779 通过（净新增 4 个：`device-real` 1 个、`device-service` 1 个、`device-mirror` 1 个、`adb` 1 个）、`npm run lint` 干净。

### B35 · 「是不是 .aix 发布包」的判断只留一份：`isAixPath()`（T-068）

- 发现：六处各自判断「这个路径是不是 .aix 发布包」，且有两种写法：`device-agent.mjs` 的 `buildPackage`（是就直接用、不调 `aiui`）、`device-e2e.mjs` 的 `runSubcommand`（是就不读 `inklab.config.json`）、`device-service.mjs` 的两处（推送时拒绝给 .aix 注入模拟 IMU；`sourceChanged()` 对 .aix 不排保存即推送）各写 `/\.aix$/i`；`project-source.mjs` 的 `createProjectSource` 与 `e2e.mjs` 的 `prepareRun` 在 `stat` 之后用 `extname(path).toLowerCase() === '.aix'`。两种写法在最后一段恰好叫 `.aix` 的路径上答案相反。B34 的记录里说「`device-agent.mjs` 里 `.aix` 文件名检查」不合并，指的是 `/^[\w.-]+\.aix$/`——设备上包文件名能不能拼进 shell 的字符白名单，问的是另一个问题——这一条仍然不合并；真正的重复是上面这六处，核实调用方时才发现。
- 先补覆盖（都先在旧代码上通过，再迁移）：新增 `__tests__/aix-path.test.mjs` 六个跨模块用例，对 `app.aix`、`APP.AIX`、`App.Aix`（是包）与 `app.aix.bak`、`app.aixx`、`app.zip`、`aix`（不是包）逐个站点钉住：`buildPackage`（是包直接用、md5 是包字节、不调 `aiui`；不是包交给 `aiui build`）、`createProjectSource`（是包得 `type: 'aix'`，不是包报「工程输入必须是目录或 .aix 文件」）、e2e 的 `main`（在碰浏览器之前，`--accept` 配 `.aix` 报「只读发布真相」，非 `.aix` 文件报「输入必须是 AIUI 工程目录或 .aix」）、推送的 IMU 分支（`.aix` 报「模拟 IMU 要从源码目录打包」，`app.aix.bak` 走到暂存）、`sourceChanged()`（用 `sleepFn` 卡住一次手动操作，`app.aix`、`APP.AIX` 不排推送，`app.aix.bak`、`app` 排）、`inklab-device info`（假 `ADB` 脚本：`.aix` 不读配置，`app.aix.bak` 去读而报 `ENOTDIR`，带坏 agentId 的源码目录报 `device.agentId`）。最后一段恰好叫 `.aix` 的那一条是有意变化，迁移后才加进表里。
- 做法：`lib/aix.mjs`（浏览器安全的纯模块，本来就放读包的 API）新增 `isAixPath(path)`——`/[^/\\]\.aix$/i`：最后一段文件名的扩展名是 `.aix`，不分大小写，`.aix` 前面要有主文件名（最后一段恰好叫 `.aix` 的没有扩展名，与 `path.extname` 一致），`/` 与 `\` 都当分隔符；只看名字，要不要再确认是文件仍由调用方 `stat`。六处全部迁移并删除旧写法；`project-source.mjs` 因此不再导入 `extname`，`e2e.mjs` 仍用它取报告目录名。新增 `device-agent`、`device-e2e`、`device-service`、`e2e` 到 `lib/aix.mjs` 的四条依赖边（`project-source` 本来就导入它），层级合规、无环。**有意的行为变化只有一类**：最后一段恰好叫 `.aix` 的路径，真机四处原来按「是包」算，现在按「没有扩展名」算（工程源与 e2e 那两处本来如此，没变）；没有调用方这样命名，`buildPackage` 与 `createProjectSource`、e2e 的用例把它钉死。
- 防回归：ESLint 同一条 `no-restricted-syntax` 里加一个选择器——精确的 `/\.aix$/` 正则字面量（不分大小写）、与 `'.aix'` 的比较、`.endsWith('.aix')`（后两者不分大小写）。`isAixPath` 的定义因为多了个主文件名前缀，本身不会被拦，不需要行级豁免（一开始写了豁免，ESLint 报「多余的指令」才删掉）。用 `eslint --stdin --stdin-filename lib/node/…` 实测（不落盘）：`/\.aix$/i`、`/\.aix$/`、`/\.AIX$/i`、`/\.aix$/i.source`、`extname(x).toLowerCase() === '.aix'`、`extname(x) !== '.aix'`、`endsWith('.aix')`、`endsWith('.AIX')`、`=== '.AIX'` 都红；`/^[\w.-]+\.aix$/`（白名单）、`` `${name}.aix` ``、`basename(x, '.aix')`、不带 `$` 的 `/\.aix/`、`=== 1`/`=== null`/`endsWith(变量)` 都不报。它仍是「别再抄一份」的提示不是安全边界：换种写法（`new RegExp('\\.aix$')`、先把 `'.aix'` 放进变量再比较）绕得过。另加 `isAixPath` 的单元用例（表驱动，不含反斜杠的路径同时与 `posix.extname` 对账）。
- 行为证据：仓库外的一次性对拍（不是常驻测试）：960 个路径（6 种目录 × 8 种主文件名 × 10 种后缀 × 有无尾部斜杠）——旧正则与新判断只在最后一段恰好是 `.aix` 的 24 条上不同；旧 `extname` 在 `resolve` 之后与新判断只在 8 条 Windows 风格路径（最后一段恰好是 `.aix`；POSIX 的 `extname` 把整串当一个文件名）上不同。`bin/inklab-e2e.mjs` 对 `fixtures/minimal.aix` 与它的大写后缀拷贝，在新旧两棵树（旧树是 `git archive` 出的 `096d908`）上进入同样的「AIX 发布包」模式、报同一条「没有 e2e 场景」。`npm run e2e -- fixtures/cap-probe-app --scenario smoke` 通过。
- 变异验证（共 17 个，全部抓住）：`aix.mjs` 6 个（不分大小写没了、不要求主文件名、没有行尾锚、反斜杠不当分隔符、点没转义、正斜杠不当分隔符）；六个站点 11 个（`device-agent` 2、`device-e2e` 2、`device-service` 3、`e2e` 2、`project-source` 2：判断删掉、取反、恒假、恒真）。
- 独立复核（只读，在 `rsync` 出的副本里跑）：结论可以提交，没有必须修的。它另外核对了：`lib/ host/ bin/ scenarios/ scripts/ fixtures/ __tests__/` 里没有第七份 `.aix` 判断（浏览器侧 `host/*.js` 也没有）；`lib/aix.mjs` 仍无 `node:`、`Buffer`、`process`，`architecture.test.mjs` 12/12；它自己设计的四个变异（`buildPackage` 改回大小写敏感、`sourceChanged` 去掉判断、IMU 分支去掉拒绝、`device-e2e` 恒读配置）都被新用例抓住；`isAixPath(undefined)`、`isAixPath(null)` 与旧正则一样为 false；`PUBLIC_SURFACE` 没登记 `isAixPath`（只有仓内 `lib/node` 用，登记等于对外承诺，不采纳）。采纳了四条：`isAixPath` 的注释不再笼统写「同 extname」，写明 `\` 的处理与 POSIX 的差异；守卫里 `endsWith` 与比较改成不分大小写（原先 `endsWith('.AIX')` 漏网，复核实测）；给 `buildPackage` 补上最后一段恰好叫 `.aix` 的用例，把有意变化钉死；文档里把有意变化的范围从「名叫 `.aix` 的单个名字」改成「最后一段恰好叫 `.aix` 的路径」（`dir/.aix` 也算）。
- 验证：`npm test` 786 通过（净新增 7 个：`aix-path` 6 个、`aix` 1 个）、`npm run lint` 干净。

### B36 · 评估结论入账：LLM 转发中途断流（Q-011/T-069）、路径分隔符与时间戳的一行式（D-031、D-032）

- 这一批不改代码：把核实过的三件事记进任务池，免得下一轮 Agent 重评。每条结论都是先用命令把事实查出来再写，不是凭印象。
- 记为待确认（Q-011，任务 T-069）：LLM 转发（`serve-llm.mjs`）在响应头已发给页面、正文传到一半上游断掉时，应用看到的是上游的状态码（通常 200）、半截正文、末尾多出的 `internal error`，连接正常结束，像一次成功的响应。原因是 `catch` 里的 502 在头已发出后自己抛 `ERR_HTTP_HEADERS_SENT`（一次性脚本实测：`writeHead` 一调用 `headersSent` 就为真，此后第二次 `writeHead` 就抛，不论有没有写过正文），异常落到 `serve.mjs` 的兜底 `res.end('internal error')`；那句 502 文案在这条路径上走不到，细节只进日志。更要紧的是 `record` 模式（`lib/caps/llm.mjs`）：仓库外的一次性实验（假上游回 200 与 `data: partial` 再掐连接，经真服务的 `/llm/chat/completions`，用 `record` 模式的 `llm.fetch` 调一次）页面里拿到 `200 "data: partial\n\ninternal error"`，`llm.recordings` 里多了一条 `{"status":200,"body":"data: partial\n\ninternal error"}`，结局记为 `record:200`——一条被截断又带着杂字的录像，replay 从此原样回放。`__tests__/serve-security.test.mjs` 的现有用例钉的是服务端这一侧的现状（B32 加的）。选哪种对外表现（保持 / 头已发出时掐断连接 / 对事件流补一帧 `event: error`）是应用可见的契约，不是纯重构，所以只写清三个选项与推荐（掐断，与「上游直接断流」时应用看到的一致），等确认。
- 评估后不做（D-031）：九处「路径分隔符改成 `/`」的一行式不合并，因为是两件事：`split(sep).join('/')` 五处处理本机文件系统给出的路径（POSIX 上是恒等变换，保住文件名里合法的反斜杠），`.replace(/\\/g, '/')` 四处处理不可信的输入路径（反斜杠必须当分隔符）。后四处自己也不是同一个函数——实测 `.\app.json` 在 `buildManifest` 得 `./app.json`、在 `normalizeProjectPath` 得 `app.json`、在 `projectFileUrl` 抛错；`normalizeProjectPath('..\\x')` 得 `null`（这正是它要保住的拦截）。顺序不一致走不到：`buildManifest` 与 `partitionAppFiles` 的生产入参都已经规范过。顺手实测出一个已知局限：POSIX 上文件名带反斜杠的工程（`a\b.js`）在 `createProjectSource().refresh()` 里因 `buildManifest` 把它改成 `a/b.js` 而 ENOENT；AIUI 工程里没有这样命名的理由，`buildManifest` 又是 `lib/*` 对外导出的函数，不修，写进了 D-031。
- 评估后不做（D-032）：17 处 `new Date().toISOString()` 及其变体不收成时间戳工具——用途分四类（记事件发生时间 8 处、日期戳 3 处、文件名或标识里的时间戳 4 处、`shots.mjs` 的统一转换 2 处），互不相关；唯一有消费方依赖格式的是 lane 的 `fetchedAt`（`runtime-lock.mjs` 的 `newer()` 拿它做同版本同平台时的字符串比较），它由 ISO 前 10 位天然保证，`fetch-engine` 那条路径有 `engine-discovery.test.mjs` 断言格式。
- 核实方式：`rg -n 'replace\(/\\\\/g|split\(sep\)\.join' lib host bin scenarios scripts`（9 处）、`rg -n "toISOString\(\)" lib host bin scenarios scripts`（17 处）、上面两个一次性实验脚本（都在仓库外，不是常驻测试）。
- 验证：只改文档；`npm test` 786 通过、`npm run lint` 干净。
