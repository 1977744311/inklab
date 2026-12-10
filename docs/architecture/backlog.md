# 架构治理任务池

治理目标与原则见 [progress.md](progress.md) 开头；现状地图见 [map.md](map.md)；已做的决策见 [adr/](adr/)。
本文件是**唯一的**待办来源：发现新的熵先记在这里，做完在同一提交里改状态。

状态：`todo` 待做 · `doing` 进行中 · `done` 已完成（附提交/批次）· `confirm` 待产品/负责人确认（不阻塞其他任务）· `drop` 评估后放弃（写明理由，防止反复重评）。
价值/风险：H 高 · M 中 · L 低。「风险」指改坏用户可见行为、基线指纹、录像键、CLI 契约的可能性，以及现有测试能否兜住。

## 一、规范偏离与重复实现清单（带验证命令）

| ID | 熵 | 证据 | 价值 | 风险 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T-001 | `lib/caps/sensors.mjs` 带两个字面 NUL 字节，git/rg 把整文件当二进制 | `LC_ALL=C tr -cd '\000' < lib/caps/sensors.mjs \| wc -c` | M | L | done（B01） |
| T-002 | 无人用的导出（AST 精确统计：9 个真死、8 个只靠测试续命、62 个仅本模块自用） | `architecture.test.mjs`「每个导出都有人用」；真死与续命项已删，仅自用项容忍（见 D-004） | H | L | done（B03） |
| T-003 | 无人调用的兼容层：`parseArgs().appDir`、manifest 与返回值里的 `appDir`/`input` 重复字段、宿主 `info.appDir` 回退、`serve.walk`、`state.inputScope`、`fetch-engine` 的 `ENGINE_ROOT`/`LOCK_PATH`。**例外**：`createInkLabServer({ appDir })` 有下游真实调用方，保留并加测试 | `rg -n "\bappDir\b\|inputScope"` | M | L | done（B03） |
| T-004 | 只有测试在用的导出（`toJSON`、`explainStampDiff`、`teardownSince`、`compositeLightingCanvas`、`scenarioById`、`extractDevtoolsWsUrl` 转出口、`nullDeviceLogs`、合约常量） | 同 T-002 | L | L | done（B03） |
| T-010 | `sleep` 在 lib/node 里定义 4 次、内联 3 次、宿主内联 2 次 | `rg -n "setTimeout\(r(esolve)?, " lib host` | M | L | done（B11：Node 侧一律 `node:timers/promises` 的 `setTimeout as sleep`——4 份本地定义、3 处内联、`device-driver` 的默认实现都删了；`stage.js` 传给 `createDriver` 的 `sleep` 与它的默认值逐字相同，也删了。浏览器侧剩 `driver`/`media` 两个可注入的默认值与宿主两处一行内联，见 D-008；`e2e.mjs` 里等 Chrome 退出的竞速、`device-scenarios` 的超时拒绝是另一种语义，不算 sleep） |
| T-011 | 单次 SHA-256 十处各写各的（含 4 个本地 `sha256` 小函数） | `rg -n "createHash\('sha256'\)" lib` | M | L | done（B11：`lib/node/hash.mjs` 的 `sha256Hex`/`md5Hex`，13 处〔含 `project-source` 的 `digest(algorithm, bytes)`、`device-agent` 的 `md5Of`〕迁完；ESLint 禁止 `createHash('sha256'\|'md5')`。留下两处有理由的：`npm-engine` 的完整性校验按清单里声明的算法动态取，`project-source.snapshotHash` 是边遍历边喂的增量哈希〔带说明的 eslint-disable〕） |
| T-012 | ADB / FFMPEG 可执行文件路径解析 12 处各自读 `process.env.ADB`，执行选项（timeout/maxBuffer）各写各的 | `rg -n "process\.env\.(ADB\|FFMPEG)" lib` | H | M | done（B08：`ADB` 只在 `adb.mjs` 读，ESLint 守着；`FFMPEG`/`AIUI` 各只有一处读取，不动） |
| T-013 | 目录遍历 `walk` 有 3 份（serve 的一份已无人用） | `rg -n "function walk" lib` | L | L | done（B11，收窄：`serve` 那份已随 T-003 删除；剩下的两份语义不同，不合并，见 D-009；顺手删掉 `imu-build.walk` 从没被读过的 `base` 形参） |
| T-014 | 本机状态路径（`ROOT`、`runtimes.lock.json`、`.engine`、`llm.local.json`、`.runs`）在 serve/fetch-engine/matrix/device-e2e 各拼一次；cacheDir 越界检查两份；引擎产物文件名 `ink-glue.js`/`engine.wasm` 散落 6 处（含宿主 URL） | `rg -n "runtimes\.lock\.json\|ink-glue\.js\|engine\.wasm" lib host` | H | M | done（B04：`paths.mjs`、`engine-store.mjs`、`LANE_FILES`，ADR-0003） |
| T-015 | 「请求的运行时 → lane」有 3–4 套实现（`resolveRuntimeId`/`selectRuntimeIds`/`e2e.resolveRequestedRuntimes`/`matrix`），另有 5 处各自从 manifest 里滤「本机可用的 lane」 | `rg -n "resolveRuntimeId\|selectRuntimeIds\|resolveRequestedRuntimes"` | H | M | done（B05：`resolveRuntimeNames`、`manifestRuntimeRegistry`；matrix 与其余入口「按整份清单 / 按本机可用」的差别仍是 Q-006） |
| T-016 | 多玩家个数 `player-count` 在宿主 5 处各自从 `location.search` 解析 | `rg -n "player-count" host` | M | L | done（B13：`multiplayer.mjs` 的 `seatCountFromSearch`，与写入它的 `playerUrl` 同处；五处读取点〔含基线指纹里的 `players:N`〕迁完。合法值取值行为不变，不合法值此前五处各算各的，现在一律按单人） |
| T-017 | 工作台 URL 参数名/规范化/构造分散：宿主各处 `URLSearchParams`、`e2e.buildPageUrl`、`workbench-modes.js` 的转发白名单（已与实际读取方漂移） | `rg -n "searchParams\|URLSearchParams" host lib` | H | M | done（B13，收窄：`lib/page-params.mjs` 登记全部 20 个参数并给出「切换工作台模式时是否带过去」，`workbench-modes.js` 的私有白名单删除、改用 `forwardedParams`；`page-params.test.mjs` 用 AST 扫描产品代码对 URLSearchParams 的读写，与登记表逐项对账。各参数的规范化留在懂它的模块里——相机/蓝牙/运行时/LLM 早已是 `xxxFromSearch(search)` 的形状，宿主里再套一层统一读取器只会多一层转发。实测漂移：转发名单里确有 `runtime`，Q-002 原说丢了它是误记） |
| T-018 | 命令行解析有 5 套手写循环；`--allow-external`/`--players`/`--scenario`/`--runtime`/`--llm` 语义复制粘贴 | `rg -n "function parse(E2e\|Matrix\|Device)?Args" lib` | H | M | done（B10，收窄：真正重复的是取值域和跨命令的命令行契约——`--llm`/`--preview`/`--lighting`/`--imu` 的合法值各只剩一份，matrix 交给 e2e 的命令行抽成 `e2eChildArgs` 并与 `parseE2eArgs` 对拍；循环本身不合并，见 D-006） |
| T-019 | 宿主 UI 重复：主题应用（`prefs.js` vs `device.js`）、`$` 取元素 4 份；核对时发现主题的存放处自相矛盾 | `rg -n "inklab.theme" host lib`；`rg -n "const \$ =" host` | M | L | done（B19：主题存储键 `THEME_STORAGE_KEY` 收进 `lib/ui-preferences.mjs`，三个读写方共用，首帧脚本这个经典脚本只能留字面量、由测试对账；顺带修了模拟器页主题刷新后丢失的缺陷——它被写进应用的隔离存储，首帧脚本读不到。`$` 与主题按钮渲染的重复评估后不并，见 D-015；其余界面偏好该放哪里见 Q-009） |
| T-020 | `serve.mjs` 696 行混了静态服务策略、热重载批处理、LLM 配置合并+转发、运行时注册表、设备路由接线；多个纯函数只为单测而导出 | 见 map.md「大模块」 | H | M | done（B07：拆出 `serve-static`/`serve-llm`/`serve-watch`，`serve.mjs` 只剩装配与入口校验；运行时注册表 `loadRuntimeRegistry` 是 serve 独用，留在原处） |
| T-021 | `device-service.mjs` 839 行：HTTP 路由层、OCR 编译、对照报告、ADB 设备枚举、会话编排同居一文件 | 同上 | H | M | done（B08 收走 ADB 枚举；B09 拆出 HTTP 面 `device-http`、场景与对照页 `device-scenarios`、OCR `device-ocr`，余 567 行是同一份会话状态上的操作，见 D-005） |
| T-022 | `e2e.mjs` 876 行：参数、LLM 场景计划/录像、产物落盘、编排混在一起 | 同上 | M | M | done（B15：拆出 `e2e-llm.mjs`〔场景声明 → 这一场的 LLM 配置、录像带归桶/钉模型/落盘〕与 `e2e-evidence.mjs`〔网络账面摘要、单场景结论、截图与录屏落盘〕，`e2e.mjs` 余 541 行只剩命令行入口、页面 URL 与跑测编排；测试按模块分开。顺带修掉一处单一来源泄漏：落盘的录像带 `version` 此前是字面量 `1`，现在取 `CASSETTE_VERSION`；原先毫无测试的归桶与落盘补了两条） |
| T-023 | `fetch-engine.mjs` 兼 CLI、站点发现编排、下载同步、清单写入；`engine-update` 为取一个函数动态 import 整个 CLI 模块 | 同上 | M | M | drop（D-013） |
| T-024 | `device-e2e.onlySerial` 与 `device-service.enable` 各写一遍「只有一副眼镜就自动选」「无线重连」 | `rg -n "soleDeviceSerial\|reconnectRemembered"` | M | M | done（B08：`readyDevices` 一份；`adb.mjs` 收走列设备与单设备选择） |
| T-025 | 同一语义的小重复：`GRAVITY`/`9.81`、JPEG mime、`SENSOR_NAMES` 与 `TRACE_SENSORS`、`camera-mode`/`bluetooth-mode` 的 normalize 同形 | `rg -n "9\.81\|image/jpeg"` | L | L | done（B10/B11：`SENSOR_NAMES`（原 `TRACE_SENSORS` 与之逐项相同）与 `GRAVITY`（三处各写各的）都进 `caps/contract.mjs`；页面里预览/光照/相机/蓝牙/IMU 模式与传感器名下拉由 `host-markup.test.mjs` 对账；JPEG mime 与两个模式模块的同形 normalize 不合并，见 D-010） |
| T-026 | 长按镜腿有两份实现（`driver.mjs` 虚拟时钟 / `host/inklab/input.js` 真实时钟） | `rg -n "longPress" lib host` | M | M | drop（D-012） |
| T-052 | 「Host 头是不是回环名」有三份各写各的：serve 的入口校验（端口可有可无、不分大小写）、真机 HTTP 面与 IMU 实时通道 upgrade（各自一份更严的正则：必须带端口、区分大小写）。同一台服务上，`Host: localhost` 能取 manifest，却取不了 `/api/device/status`；这是 DNS 重绑定的防线，不该有三种口径 | `rg -n "localhost" lib/node` | M | L | done（B14：`lib/node/loopback.mjs` 的 `isLoopbackHost` 一份，三处共用；ESLint 禁止别处再写含 `localhost` 的正则字面量。真机两处随之放宽到与主服务一致：带不带端口、大小写都认——放进来的仍只有两个回环名；真机 HTTP 面前面还有 serve 的这道校验，IMU 实时通道的 upgrade 不经 serve 的入口校验、这是它唯一的一层。浏览器在默认端口上发的 Host 不带端口，此前真机接口会拒掉它） |
| T-053 | 样式里写死的颜色：`theme.css` 头注释写着「颜色只在这里定义；页面样式只引用变量」，实际 `device.css`/`simulator.css` 有 11 处 `#000`、`#a7b4ae` 与两份相同的 `rgba(0,0,0,.18)` 阴影，没有任何东西守着这条规则 | `rg -n "#[0-9a-fA-F]{3,8}\b\|rgba?\(" host --glob '*.css'` | M | L | done（B16：`--screen-black`/`--screen-text`/`--screen-shadow` 三个与主题无关的令牌收进 `theme.css`，两份样式表迁完、零字面量；`design-tokens.test.mjs` 守「`theme.css` 之外没有颜色字面量」与「每个 `var(--x)` 都有人声明」。真浏览器里 4 种页面 × 浅/深两套主题共 2 362 条元素记录的计算样式改动前后逐项相同） |
| T-054 | `npm test` 没有超时：被测代码回归时，一个等不到的 promise 会让用例（进而整次测试）挂住而不是变红，CI 上只能等平台的作业超时。实测：把 `lib/caps/net.mjs` 的延迟多加 1ms，`caps-net.test.mjs` 的延迟用例挂住超过 60 秒（B17 复审发现） | 变异后跑 `node --test __tests__/caps-net.test.mjs` 不返回；加 `--test-timeout=5000` 就 5 秒红 | M | L | done（B18：`npm test` 带 `--test-timeout=120000`，每个用例至多跑 2 分钟，最慢的真实用例约 14 秒；`package.test.mjs` 钉着这个旗标不被删。单文件的 `node --test <file>` 写法不带，本机可以直接 Ctrl-C） |
| T-027 | 宿主大文件：`console.js`（相机/蓝牙/传感器块）、`stage.js`（`bootStage`）、`device.js`（hybrid 块） | 见 map.md | M | M | done（B20：`console.js` 544 → 225 行，相机、蓝牙、传感器三块各成一个面板模块、`guard`/`guardStages` 收进 `console-kit.js`，全部逐字搬运、调用顺序不变；真浏览器里 94 个元素的监听清点与 42 步行为前后逐项相同。`stage.js`、`device.js` 评估后不拆，见 D-016） |
| T-055 | `danglingImports` 只查说明符指向的文件在不在，不查**命名导入是否真被目标模块导出**。B20 变异验证时把 `console-kit.js` 的 `export function guardStages` 去掉 `export`，两个调用方仍在 `import { guardStages }`，`npm test` 全绿；`host/` 下的模块一导入就读 DOM、Node 里装载不了，这类错只有真浏览器（e2e smoke，要引擎与 Chrome）才暴露，而且是整页起不来 | 变异：`host/inklab/console-kit.js` 里 `export function guardStages(` → `function guardStages(`，跑 `node --test __tests__/architecture.test.mjs` 仍通过 | H | L | done（B21：`architecture-rules.mjs` 的 `missingNamedImports`，在 `architecture.test.mjs` 里对真仓库跑；静态 import 与 `export … from` 的每个名字都要在目标模块的导出里（含 `export *` 转出、默认导出不经它转出）。动态 import、`export *` 同名冲突、`import d, * as ns` 不查。真仓库当前 457 条命名导入边全部对得上；对拍 Node 真实链接器 25 个合成用例，24 个一致，唯一分歧是上面不查的冲突类） |

## 二、可执行约束（Enforceable Architecture）

| ID | 约束 | 落点 | 价值 | 风险 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T-040 | 全仓库模块图：无环、按目录分层的依赖方向、每个模块可从某个入口到达、import 可解析、浏览器侧不碰 Node；`boundaries`/`host-modules` 并入 | `architecture.test.mjs` + `support/{module-graph,architecture-rules}.mjs` | H | L | done（B02） |
| T-047 | 每个导出必须有人用：产品代码 import、本模块自用，或登记在公开面；只被测试引用且自身无人用 = 死代码 | `architecture-rules.mjs` 的 `unusedExports` | H | M | done（B03） |
| T-048 | 下游真实依赖面（实测）登记为 `PUBLIC_SURFACE` 并有存在性契约测试，成为「公开面」的唯一登记处（ADR-0002） | `architecture-rules.mjs` + `architecture.test.mjs` | H | L | done（B03） |
| T-051 | serve 层缺行为基线：manifest 字段与路由表、LLM 配置到转发、热重载的 SSE 接线都没有端到端断言，拆 `serve.mjs`（T-020）无从验证 | 新增 `serve-{manifest,llm,watch}.test.mjs` | H | M | done（B06） |
| T-050 | `/engine/*`（指向默认 lane 的旧别名路由）仓库内外都没有调用方，只剩 `serve-security` 测试里的路径；属于对外 HTTP 面 | `rg "/engine/" lib host __tests__` | L | L | todo（动手前再核一遍下游） |
| T-049 | 自动化面契约：下游在用的 `window.__inklab` 方法名（`stages`、`startRecording`、`stopRecording`、`recording`、`driver`、`runScenario`、`press`）与 `state` 字段（`previewMode`、`lighting`）有测试钉住；与 docs/guide.md 的自动化面对账 | `automation-surface.test.mjs` + `architecture-rules.mjs` 的 `AUTOMATION_SURFACE` | M | L | done（B12：登记表 + 三处字面量〔`state`、`Object.assign(state, …)`、多玩家 `facade`〕按 AST 读出键；登记成员单玩家页上必须有，只在 facade 里才有的成员钉成 `activePlayer`/`clearAllCaches`/`selectPlayer`；文档、宿主注释、e2e 驱动、示例场景里写到的 `__inklab.<成员>` 必须存在。当场抓出一处文档错：`runtime-notes.md` 写 `window.__inklab.probe.calls`，探针实际挂在 `stages[i].probe`，已改正。只看第一段名字，别名与方括号写法是已知盲区，见测试头注） |
| T-041 | 规范实现的防回归：禁止再写本地 `sleep`/单次 `sha256`/`process.env.ADB`；浏览器侧禁 `lib/node` | ESLint `no-restricted-syntax`（只用核心规则；B04 起一条规则，往里加即可：本机状态字面量、lane 文件名、adb 可执行文件〔B08〕、单次 sha256/md5 摘要〔B11〕）；浏览器侧不碰 Node 由 `architecture.test.mjs` 守；`sleep` 不加守卫，见 D-011 | H | L | done |
| T-042 | 发布包无运行时依赖（`dependencies`/`peerDependencies` 为空） | `package.test.mjs` + `architecture-rules.mjs` 的 `nonBuiltinImports` | M | L | done（B12：`package.json` 不许出现任何依赖字段；Node 侧产品代码只许 import `node:` 内置与仓库内文件——此前只有浏览器侧管这个，Node 侧引入一个 devDependencies 里有的包会在开发机上照常跑、到用户那里才炸。`createRequire`/`import(变量)` 读不出说明符，不在范围） |
| T-043 | `README.md` 与 `README.zh-CN.md` 的章节标题一一对应 | `readme-parity.test.mjs` | M | L | done（B12：译文不可能逐字对，改比与语言无关的五样——章节层级序列、`--旗标`、`inklab*` 命令名、环境变量、引用的仓库路径；比对时代码围栏不算章节，但算路径） |
| T-044 | 兼容面契约测试：录像键归一化 + `CASSETTE_VERSION`、基线指纹输入字段 | `compat-golden.test.mjs` | H | M | done（B12：把具体输出值钉死，而不是「同输入同输出」——算法整个换掉旧测试照样全绿。同一份测试在原始基线 `250fa1b` 上同样通过，证明前 11 批没碰过这两套算法） |
| T-045 | 测试支持代码：`withTemp`、手动推进的假时钟、本地 HTTP 服务；消除每个测试各写一遍 | `__tests__/support/`；`rg -n "setTimeout: *\(" __tests__` | M | L | done（B06：`serve-sandbox.mjs` 收走 serve 三个测试的沙箱搭建。B17：九份手写的「手动推进」假时钟〔`caps-net/llm/speech/sensors/media/bluetooth`、`serve-watch`、`head-pose`、`device-imu`〕收成 `support/fake-clock.mjs`，旧的全删，`fake-clock.test.mjs` 钉语义并守「不再手写计时器轮」；`withTemp`/本地 HTTP 小服务评估后不并，见 D-014） |
| T-046 | 一条规则一个出处：AGENTS.md / CONTRIBUTING.md / 测试头注里重复叙述的分层与兼容规则，只留一个权威表述其余指过去 | docs | L | L | todo |

## 三、待确认（需要产品/负责人决定，不阻塞其他任务）

| ID | 事项 | 为什么不能自己定 |
| --- | --- | --- |
| Q-009 | 模拟器页的另三项界面偏好（`inklab.controls`、`inklab.hints`、`inklab.inspectorCollapsed`）经 `installPlayerStorage` 的隔离视图写进了**被测应用的存储命名空间**：①应用自己的 `localStorage` 里会多出这些键（真浏览器实测：全新档案点一下「说明」开关，`inklab-<hash>-player-1:inklab.hints` 就出现在应用命名空间里）；②这些偏好跟着应用与座位走，换个工程、换个座位又回到默认。主题已在 B19 迁到原始存储（首帧脚本必须读得到） | 迁出就变成全局偏好、旧值不会跟过去（一次性回到默认），不迁就是现状「每个应用各记各的」——哪个是想要的，是产品的选择。迁出的改动很小：删掉 `prefs.js` 里 `storageFor` 的分支、一律用 `hostLocalStorage`，`ui-preferences.test.mjs` 里那条路由守卫跟着改 |
| Q-001 | `players.html`（多玩家网格）不加载 `theme-init.js`/`theme.css`，忽略用户的浅色/深色偏好，`players.css` 自带一套暗色硬编码（15 处）；`workbench-modes.css` 为这个页面给 `var()` 留了暗色回退值（9 处） | 属于可见外观变化。确认后让它加载 `theme.css` 并清空 `design-tokens.test.mjs` 的 `UNTHEMED_PAGE_COLORS`（守卫已按文件登记了这 24 处，只许减不许增） |
| Q-002 | 切换「模拟器/真机/并排」时只转发 `PAGE_PARAMS` 里 `forward: true` 的参数（`lib/page-params.mjs`），丢失 `widget`（预览入口）；`player`/`player-count`/`embedded` 是座位身份，不带是对的，`runtime` 其实在转发之列 | 要不要带 `widget`：把登记表里它的 `forward` 翻成 `true` 即可，但这是可见的导航行为变化（倾向视为缺陷，需确认丢参是否有意） |
| Q-003 | `inklab-device <app> --scenario` 在代码里强制 `--serial`，`docs/device.md` 写「只有一副眼镜可省略」 | 要改代码还是改文档，取决于期望行为 |
| Q-004 | `inklab`（serve）把未知 `--xxx` 当位置参数静默吞掉，`inklab-e2e`/`inklab-matrix` 会报错退出 | 统一会改变 CLI 行为/退出码 |
| Q-005 | `window.__inklab` 直接就是内部 `state` 对象，内部字段（`mods`、`llmOverride` 等）随公开面泄漏 | 收窄会破坏可能存在的外部 CDP 脚本 |
| Q-007 | `package.json` 的 `exports: { "./lib/*": … }` 把整个 `lib/` 变成未文档化的公开面（下游实测只用其中一小部分） | 收窄成显式列表会破坏未知下游，需要决定公开面承诺范围 |
| Q-006 | `inklab-matrix --runtime` 按整份清单解析通道名（含未缓存的 lane），与 `inklab`/`inklab-e2e` 按「本机可用」解析不一致 | 统一会改变 matrix 的行为 |
| Q-008 | 一批命令行旗标在 `README.md`、`README.zh-CN.md` 与 `docs/{guide,device,runtime-notes}.md` 里都查不到：`--cassette`、`--save-cassette`、`--no-netguard`、`--boot-timeout`、`--scenario-timeout`、`--video`、`--note`、`--overwrite`（`--lighting`、`--llm`、`--preview`、`--report-dir`、`--out`、`--page`、`--agent` 只出现在 `docs/` 里，README 没写；`docs/architecture/` 不算用户文档） | 要不要补文档、补到哪（用户规则：不主动写文档），以及哪些旗标算对外承诺 |

## 四、已放弃（评估后不做）

| ID | 事项 | 理由 |
| --- | --- | --- |
| D-016 | 拆分 `host/inklab/stage.js` 的 `bootStage`、`host/device.js`（B20 评估 T-027 的另两项） | `bootStage` 是每条引擎通道从「建视图」到「装能力、接日志、打开包」的**一条顺序流水线**（约 130 行），中间的局部量（`eventCounts`、`rawDispatch`、能力表与它的埋点包装）一路被后面的步骤用着：拆成几个函数就得传一把参数袋，是浅模块。`device.js` 是单个页面脚本：各区块（状态刷新、推送、场景、日志 SSE、IMU 与头部姿态、主题与侧栏）共享同一个模块级 `state`、`api`、`note`，而且 `controls()` 里按 id 一次性启停所有区块的按钮（连 `#imu-apply,#imu-live-panel button` 也在里面）——把区块拆出去，新增一个区块仍然要改 `controls()` 和渲染入口，局部性并没有得到；还得新建一个共享状态模块，并动到 `window.__inklab = state`（自动化面，`automation-surface.test.mjs` 读这个文件的字面量）。更要紧的是这个页面只有接着真机才走得到大部分代码，现有的自动化手段（静态检查 + 监听清点）验证不了「搬完行为不变」。`console.js` 能拆是因为各块真的互不依赖、只共享两个动作外壳，且无设备也能在 cap-probe-app 上逐控件对拍。以后真机页新增一个独立区块时，直接把它写成自己的模块 |
| D-015 | 合并四份 `$ = (id) => document.getElementById(id)`（`host/inklab/dom.js`、`device.js`、`players.js`、`device-mirror.js` 内部），以及主题按钮渲染的两份（`prefs.js` 的 `applyUiTheme`、`device.js` 的 `applyTheme`，各五六行：图标、提示、`aria-label`） | `$` 是一行别名：`dom.js` 在导入时就用它去取模拟器页专有的七个面板（`panes`），别的页面导入它等于绑上那页的 DOM；为一行代码另立模块，调用方照样要 import，复杂度没降（同 D-008）。主题按钮：两个页面状态模型不同（模拟器页有 `state.theme` 与偏好写入口，真机页直接写存储），能共用的规则——合法取值、下一个主题、存储键——已经各只有一份（`ui-preferences.mjs`）；剩下的渲染要放进 `lib/` 就得让这个「不读 DOM」的纯模块去碰 DOM |
| D-014 | 把测试里的临时目录（`mkdtemp` 36 处、分布在 20 个文件）与本地 HTTP 小服务（`createServer` 12 处、9 个文件）收成公共 helper；把 `driver.test` 的记账虚拟钟、`asr-stream` 的「全放行」钟、`timers.push(fn)` 小桩并进 `fake-clock.mjs` | 临时目录：三种清理生命周期（每个用例 `t.after`、整文件 `before/after`、回调式 `try/finally`），且 `engine-store`、`device-ocr`、`device-scenarios` 的本地 helper 已经带着各自的建目录/写骨架逻辑；统一后每处只省一两行，却要在 36 处改写清理时机。HTTP 小服务：每个服务的 handler 就是用例的内容（假 npm 站点、假上游 LLM、假真机代理），能共用的只有 `listen(0)`/取端口/`close` 三行。三类假钟语义与计时器轮不同：`driver.test` 的钟是「睡多久时间走多久并记账」（测的是驱动层的 `waitedMs` 记账），`asr-stream` 的钟没有时间概念只放行排队的回调，`timers.push(fn)` 只收回调——并进去要么给计时器轮加一堆开关，要么让这些测试读不懂 |
| D-013 | 拆分 `fetch-engine.mjs`（CLI、站点发现编排、下载同步、清单写入），或把 `engine-update` 的动态 import 改成静态 | 这几步共享同一条「站点 → lane → 清单」流水线与同一组进度/重试提示：拆开要把进度对象、lane 规划结果、清单写入在模块间传来传去，复杂度只是搬家。`engine-update` 的动态 import 是刻意的懒加载——启动服务时不为一次可能用不上的更新检查装载整条下载链——`record` 本身又可注入、测试不依赖它。仅有的重复是文件内四处 `onRetry` 提示闭包（一处是局部的 `retryNotice`，另三处内联：两处 tarball、一处 wasm），改动点只是文案，不构成平行实现；整条下载链由 `fetch-engine.test.mjs`、`download.test.mjs` 钉住，但提示文案只有 glue/wasm 那一处有断言，另外三处没有，为它动刀得不偿失 |
| D-012 | 合并长按镜腿的两份实现（`lib/driver.mjs` / `host/inklab/input.js`） | 共享的部分已经是单一来源：`TOUCH_LONG_PRESS`（按键、keyup 间隔、唤醒延迟、关键词）两边同取。剩下的是同一个四步序列落在两种不同的时钟模型上——驱动层用注入的 `sleep`/`now` 并记 `stats.waitedMs`（虚拟时间，可确定性断言），宿主用真实 `setTimeout`、模块级 `longPressing` 单飞保护与 `lastStamp`，并经 `sendInput`/`wake` 进证据账。合并只能让一方背着另一方的时钟/并发/记账参数，或把宿主的人为输入也塞进驱动层，复杂度只是搬家 |
| D-011 | 给 `sleep` 一行式加 ESLint 守卫 | `no-restricted-syntax` 同名规则后者整体覆盖前者：只管 `lib/node` 就得另开一块，把前面所有选择器和 `ignores` 复制一遍（或给浏览器侧那四处一行式各加豁免）；而回归的代价只是「又多一份一行代码」，不涉及兼容面、数据或行为，`node:timers/promises` 又是平台自带的惯用法，评审里一眼可见 |
| D-010 | 合并 JPEG mime 常量（`browser-camera.mjs` 与 `caps/media.mjs` 各一份）、合并 `camera-mode`/`bluetooth-mode` 两个同形的 normalize | `browser-camera.mjs` 是不依赖别的模块的叶子，为一个字符串常量去 import 整个假媒体实现是倒挂；两个模式模块各二十行、取值域不同，合并成「模式解析器工厂」是为形式统一而新增抽象 |
| D-009 | 合并 `project-source.walk` 与 `imu-build.walk` | 前者返回工程里**全部**文件的相对路径（排序、含隐藏与依赖目录，由 bundle 规则再筛），后者只收 `.mjs/.js/.ink`、返回绝对路径并跳过隐藏/依赖/测试目录；合并要么加一串选项、要么改变其中一方的结果 |
| D-008 | 为浏览器侧的 `sleep` 另立公共模块（`driver.mjs`/`caps/media.mjs` 的可注入默认值、`players.js`/`device.js` 两处一行内联） | `lib/caps` 只能依赖 `lib/caps`，`media.mjs` 的默认值进不了公共模块；`driver.mjs` 的默认值本身就是注入点；宿主两处是一行内联。为共用一行实现新增一个模块，调用方照样要 import 它，复杂度没降 |
| D-007 | 为默认光照 `absolute-dark`、默认预览 `studio` 抽 `DEFAULT_*` 常量（现散在 `lighting.mjs` 回落、`state.js`、`e2e.mjs`、`matrix.mjs`、宿主 `e2e.js` 等十来处） | 两个默认值是对外契约（`last-run.json` 的 `preview`/`lighting` 字段、`?preview=`/`?lighting=` 缺省、「默认回归证据对齐 Studio 黑底」有测试钉死），改了就是破坏性变更，不是「改一处」的维护场景；抽常量只增加一层间接 |
| D-006 | 用声明式旗标表或 `node:util.parseArgs` 取代 5 套手写解析循环 | 五个命令的缺值/未知旗标/数字解析语义各不相同（`serve` 吞未知旗标即 Q-004，e2e 报错退出 2，`inklab-device` 报英文 `Unknown argument`，`--port` 一个会得 `NaN` 一个回落 0，`--llm` 缺值静默忽略），统一表格要么改行为、要么把这些差异搬进每个旗标的选项里，表比循环更长；`util.parseArgs` 还会改变错误文案与 `--x=y` 写法的接受面。真正重复的部分（合法值清单）已经在 B10 收成一份 |
| D-005 | 继续拆 `createDeviceService` 闭包（推送管线、场景运行、录像落盘各成模块） | 它们共享同一份可变会话状态（lease/operation/serial/pushState/imu/logs）：拆出去要么传一串 getter/setter，要么模块间共享可变对象，复杂度只是搬家。无状态的部分（HTTP 面、OCR、场景装载、对照页）已在 B09 拆出 |
| D-004 | 把「只在本模块内使用、没人 import」的 62 个导出逐个去掉 `export` | 纯形式收窄：对内零收益，对 `./lib/*` 通配出口的未知下游有风险；规则只拦「没人用」，不拦「多导出」 |
| D-001 | 合并 `media`/`llm`/`bluetooth` 三套 `failNext` | 三者故障种类与语义各不相同，合并会模糊「真机会出的毛病」的差别 |
| D-002 | 合并 `STEP_KINDS` 与 `DEVICE_STEP_KINDS` | 模拟器步骤与真机步骤是两套能力集，合并是为形式统一而合并语义不同的概念 |
| D-003 | 改动 `stableStringify`/`normalizeRequestBody`/`CASSETTE_VERSION`、`lib/stamp.mjs` 的输入 | 兼容面：会使用户已有的录像带/截图基线整体失效 |
