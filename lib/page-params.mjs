// 工作台页面（模拟器 / 真机 / 多玩家）认得的 URL 查询参数：总表只在这里。
//
// 各参数的读取与规范化留在懂这个值的模块里（camera-mode、runtime-lock、multiplayer……），
// 这里只回答两件事：页面到底认哪些参数；在「模拟器 / 真机 / 并排」三个页面之间切换时，哪些要带过去。
// page-params.test.mjs 扫描全仓库对 URLSearchParams 的读写，要求与本表逐项一致：
// 新增参数必须先在这里登记并表态要不要转发，删掉最后一处用法时也要同时删掉表项。
//
// forward：切换工作台模式时带过去。模拟器怎么跑（引擎、预览、相机、LLM……）带；
// 「我是哪一席」「这次的一次性动作」这类只属于当前页面的不带。`widget` 现在不带，该不该带是待确认事项（Q-002）。
export const PAGE_PARAMS = Object.freeze({
  runtime: { forward: true, about: '运行时 lane 或通道名（runtimes 的单数写法）' },
  runtimes: { forward: true, about: '运行时 lane 或通道名，逗号分隔，最多 4 条并排对比' },
  players: { forward: true, about: '玩家个数 1–6；大于 1 时服务端给多玩家网格页' },
  preview: { forward: true, about: '预览模式（PREVIEW_MODES）' },
  lighting: { forward: true, about: '光学预览的光照档（LIGHTING_PROFILES）' },
  camera: { forward: true, about: '相机来源（CAMERA_MODES）' },
  bluetooth: { forward: true, about: '蓝牙来源（BLUETOOTH_MODES）' },
  netguard: { forward: true, about: '0 / off / false 关掉外域出网闸' },
  llm: { forward: true, about: 'LLM 模式（LLM_MODES）' },
  cassette: { forward: true, about: 'replay 用的录像带路径' },
  'llm-model': { forward: true, about: 'replay 时钉进录像键的模型名' },
  probe: { forward: true, about: '出现即装回声探针，记录引擎真实调用的能力参数' },
  widget: { forward: false, about: '预览入口（widget 路径）' },
  player: { forward: false, about: '这一页是多玩家网格里的第几席（1–6）' },
  'player-count': { forward: false, about: '这一席所在网格的座位总数，由 playerUrl 写入' },
  embedded: { forward: false, about: '这一席嵌在网格里（隐藏页眉）' },
  'hybrid-seat': { forward: false, about: '这一页是「真机 + 模拟器」里的模拟器席位' },
  simulator: { forward: false, about: '真机页上 =1 表示「真机 + 模拟器」模式' },
  'clear-cache': { forward: false, about: '一次性：装载时清空本席位的缓存，随后从地址栏去掉' },
  'e2e-doc': { forward: false, about: 'e2e runner 写入的令牌，用来认出导航后的新文档' },
});

/** 切换工作台模式时带过去的查询参数：按登记顺序，只含当前地址里有的。 */
export function forwardedParams(search) {
  const current = new URLSearchParams(String(search));
  const forwarded = new URLSearchParams();
  for (const [name, { forward }] of Object.entries(PAGE_PARAMS)) {
    if (forward && current.has(name)) forwarded.set(name, current.get(name));
  }
  return forwarded;
}
