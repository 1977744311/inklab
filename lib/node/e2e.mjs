// e2e.mjs — AIUI 工程的端到端跑测：内嵌 InkLab 服务 + 无头 Chrome + CDP 驱动宿主页面。
//
//   npm run e2e -- fixtures/cap-probe-app                # 跑工程全部 e2e 场景
//   npm run e2e -- <app|package.aix> --scenario onboarding-goal  # 只跑指定场景（可多次给）
//   npm run e2e -- <app> --runtime <lane>                        # 钉到清单里的一条命名运行时 lane
//   npm run e2e -- <app> --accept                                # 把本次截图收为基线
//   npm run e2e -- <app> --scenario x --llm record               # 录 LLM 录像（落回场景声明的那份）
//   npm run e2e -- <app> --llm replay --cassette e2e/cassettes/x.json
//   npm run e2e -- <app> --llm live                              # 真模型抽检（不进默认闸，内容不确定）
//   npm run e2e -- <app> --headed                                # 开窗跑（排障看画面）
//   npm run e2e -- <app> --no-video                              # 关掉逐场景舞台录屏（默认开，成片进 e2e/report/<id>/）
//   npm run e2e -- <app> --no-netguard                           # 放开外域出网（默认挡下，见 caps/net.mjs）
//
// 分工（和 Playwright 一个道理）：InkLab 是测试框架，仓库级复用；测试内容是工程资产——
//   <app>/e2e/scenarios/   场景脚本（宿主页面下拉框里的「工程场景」就是它们）
//   <app>/e2e/cassettes/   LLM 录像（replay 模式喂，确定性、不出网、不用密钥）
//   <app>/e2e/baselines/   截图基线（png + 同名 json 元数据：capturedAt / sourceStamp）
//   <app>/e2e/report/      本次跑测产物（不入库）
//
// ── 场景级 LLM 声明（「on 与 off 一条命令一起跑」）─────────────────────────
// LLM 模式**不是整轮一个**：场景可以自己声明要什么模式。runner 把配置写进页面 URL，
// 场景之间整页导航；这既重建能力层，也清掉 glue/wasm 跨 InkView 缓存的 Web Bluetooth wrapper。
//
//   export default { id:'llm-fc-intent',
//     llm: { mode:'replay', cassette:'e2e/cassettes/llm-fc-intent.json', model:'inklab-cassette' }, … };
//
// 不声明的场景吃整轮缺省（命令行 `--llm`；没给时有 `e2e/cassettes/default.json` 就 replay，否则 off）。
// **命令行显式给的 `--llm` 恒赢**——`--llm live` 一把切成真模型抽检、`--llm record` 一把重录，
// 都不必逐个场景改声明。详见 e2e-llm.mjs 的 resolveScenarioLlm。
//
// 为什么走真浏览器而不是在 Node 里跑引擎：引擎 wasm 要 canvas/Skia 的宿主环境，Node 没有；
// 宿主页面的 __inklab 自动化入口当初就是按 CDP 设计的（docs/guide.md「自动化接口」），
// 且所有程序化输入都带手动 pump 帧——这正是无头/后台标签页里能跑通的原因（docs/runtime-notes.md《焦点与帧》）。
//
// 零新依赖：CDP 用 Node ≥22 自带的全局 WebSocket；Chrome 用系统装好的（INKLAB_CHROME 可指定）。
//
// 顶层只有定义，副作用都在 main() 里——__tests__ 只 import 纯逻辑。
// 本文件是命令行入口与一轮跑测的编排；分出去的三块：
//   e2e-browser.mjs   浏览器一侧（找 Chrome / 起实例 / CDP / 等宿主就绪 / 核对隔离）
//   e2e-llm.mjs       场景级 LLM 声明 → 这一场的配置、录像带归桶与落盘、录像键钉模型
//   e2e-evidence.mjs  网络账面摘要、单场景结论、截图与录屏落盘

import { mkdir, mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';

import { isAixPath } from '../aix.mjs';
import { playerCount } from '../multiplayer.mjs';
import { createInkLabServer } from './serve.mjs';
import { autoUpdateEngines } from './engine-update.mjs';
import {
  assertE2eIsolation, createCdp, evalInPage, findChrome, launchChrome, waitForHostReady,
} from './e2e-browser.mjs';
import { formatReport } from '../shots.mjs';
import { LLM_MODES } from '../caps/llm.mjs';
import { addToCassetteBucket, describeLlm, resolveScenarioLlm, saveCassettes, shouldNavigateForScenario } from './e2e-llm.mjs';
import { fetchShotDataUrl, judgeScenario, pullRecording, saveShots, summarizeNetLog } from './e2e-evidence.mjs';
import { LIGHTING_PROFILES, PREVIEW_MODES } from '../lighting.mjs';
import { USAGE } from './cli-meta.mjs';
import { manifestRuntimeRegistry, resolveRuntimeNames } from '../runtime-lock.mjs';

// ── 纯逻辑（可单测） ────────────────────────────────────────────────────

export function parseE2eArgs(argv) {
  const opts = {
    appDir: null, scenarios: [], llm: null, cassette: null,
    accept: false, headed: false, chrome: null, port: 0, netGuard: true,
    saveCassette: null, bootTimeoutMs: 60_000, scenarioTimeoutMs: 240_000,
    video: true, runtime: null, reportDir: null, preview: 'studio', lighting: 'absolute-dark',
  };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { i += 1; return argv[i]; };
    if (a === '--scenario') opts.scenarios.push(...String(next()).split(',').filter(Boolean));
    else if (a === '--llm') opts.llm = next();
    else if (a === '--cassette') opts.cassette = next();
    else if (a === '--save-cassette') opts.saveCassette = next();
    else if (a === '--allow-external') {
      const pattern = next();
      if (!pattern || pattern.startsWith('--')) throw new Error('--allow-external 需要 URL 模式');
      (opts.allowExternal ||= []).push(pattern);
    }
    else if (a === '--players') opts.players = playerCount(next());
    else if (a === '--widget') {
      const path = next();
      if (!path || path.startsWith('--')) throw new Error('--widget 需要 app.json 中的小组件路径');
      opts.widget = path;
    }
    else if (a === '--runtime') opts.runtime = next();
    else if (a === '--report-dir') opts.reportDir = next();
    else if (a === '--preview') opts.preview = next();
    else if (a === '--lighting') opts.lighting = next();
    else if (a === '--accept') opts.accept = true;
    // 外域出网默认挡下（caps/net.mjs guardExternal）。这个开关只用来 A/B「是不是那道闸的锅」，
    // 常规跑测别开——开了应用里硬编码的线上域名会真的打到别人的生产后端。
    else if (a === '--no-netguard') opts.netGuard = false;
    // 每个场景的主舞台录屏默认开着（成片进 e2e/report/<id>/，随报告一起可再生、不入库）。
    else if (a === '--no-video') opts.video = false;
    else if (a === '--headed') opts.headed = true;
    else if (a === '--chrome') opts.chrome = next();
    else if (a === '--port') opts.port = Number(next()) || 0;
    else if (a === '--boot-timeout') opts.bootTimeoutMs = Number(next()) || opts.bootTimeoutMs;
    else if (a === '--scenario-timeout') opts.scenarioTimeoutMs = Number(next()) || opts.scenarioTimeoutMs;
    else if (a.startsWith('--')) throw new Error(`不认识的参数 ${a}`);
    else rest.push(a);
  }
  opts.appDir = rest[0] || null;
  if (opts.llm && !LLM_MODES.includes(opts.llm)) {
    throw new Error(`--llm 只能是 ${LLM_MODES.join('/')}，收到 ${opts.llm}`);
  }
  const lightings = LIGHTING_PROFILES.map((profile) => profile.id);
  if (!lightings.includes(opts.lighting)) {
    throw new Error(`--lighting 只能是 ${lightings.join('/')}，收到 ${opts.lighting}`);
  }
  const previews = PREVIEW_MODES.map((mode) => mode.id);
  if (!previews.includes(opts.preview)) {
    throw new Error(`--preview 只能是 ${previews.join('/')}，收到 ${opts.preview}`);
  }
  return opts;
}

/** 宿主页面地址：E2E 永远钉死 mock 相机与蓝牙，避免无头/CI 触碰真实硬件权限。 */
export function buildPageUrl(base, {
  llmMode, cassette, model, netGuard, documentToken, runtime, preview, lighting, widget,
} = {}) {
  const u = new URL(base);
  u.searchParams.set('camera', 'mock');
  u.searchParams.set('bluetooth', 'mock');
  if (llmMode) u.searchParams.set('llm', llmMode);
  if (cassette) u.searchParams.set('cassette', cassette);
  if (model) u.searchParams.set('llm-model', model);
  if (documentToken) u.searchParams.set('e2e-doc', documentToken);
  if (runtime) u.searchParams.set('runtimes', runtime);
  if (widget) u.searchParams.set('widget', widget);
  if (preview) u.searchParams.set('preview', preview);
  if (lighting) u.searchParams.set('lighting', lighting);
  // 只在**显式关掉**时才写参数：默认挡下由宿主自己决定，URL 里不留噪声。
  if (netGuard === false) u.searchParams.set('netguard', '0');
  return u.toString();
}

// ── 一轮跑测的流水线 ────────────────────────────────────────────────────

/** 解析输入（目录 / .aix）、整轮缺省的 LLM 模式、报告目录——都能在碰浏览器之前定下来。 */
async function prepareRun(opts) {
  const APP_INPUT = resolve(process.cwd(), opts.appDir);
  const inputInfo = await stat(APP_INPUT).catch(() => null);
  const isAix = Boolean(inputInfo?.isFile() && isAixPath(APP_INPUT));
  const APP_DIR = inputInfo?.isDirectory() ? APP_INPUT : null;
  if (!APP_DIR && !isAix) throw new Error(`输入必须是 AIUI 工程目录或 .aix：${APP_INPUT}`);
  if (isAix && opts.accept) throw new Error('.aix 是只读发布真相，不能把基线写回包内；请对源码目录使用 --accept');
  if (isAix && opts.llm === 'record') throw new Error('.aix 是只读发布真相，LLM record 请在源码目录执行');
  // LLM 模式：显式给了听显式的；没给时有 default 录像就 replay（确定性优先），否则 off。
  let llmMode = opts.llm;
  if (!llmMode) {
    if (opts.cassette) llmMode = 'replay';
    else {
      try {
        if (!APP_DIR) throw new Error('package has no writable e2e root');
        await stat(join(APP_DIR, 'e2e/cassettes/default.json'));
        llmMode = 'replay';
      } catch { llmMode = 'off'; }
    }
  }

  const startedAt = new Date().toISOString();
  const reportDir = opts.reportDir
    ? resolve(process.cwd(), opts.reportDir)
    : (APP_DIR
      ? join(APP_DIR, 'e2e', 'report')
      : join(dirname(APP_INPUT), 'inklab-report', basename(APP_INPUT, extname(APP_INPUT))));
  const reportRel = APP_DIR && !opts.reportDir ? 'e2e/report' : '.';
  await mkdir(reportDir, { recursive: true });
  return { APP_INPUT, APP_DIR, isAix, llmMode, startedAt, reportDir, reportRel };
}

// 网络账面逐场景收：`reload()` 会重建能力层，`__inklab.caps.net` 只留最后一轮的账，
// 跑完再取等于把前几场的记录扔了。取全部玩家的 fetch/WS 判定与计数——整条 body **不进报告**
// （那是用户数据，报告要贴进 issue），域名与判定足够回答「有没有东西真打出去」。
const NET_LEDGER_EXPR = `(() => {
  const labs = __inklab.players?.length > 1 ? __inklab.players.map(p => p.lab) : [__inklab];
  return {
    rows: labs.flatMap((lab, player) => (lab.caps?.net.requests || [])
      .filter(r => r.layer === 'fetch' || r.layer === 'ws')
      .map(r => ({ layer:r.layer, player:player+1, url:r.url, method:r.method, decision:r.decision,
        allowPattern:r.allowPattern, sent:r.sent, received:r.received, code:r.code }))),
    stats: { truncatedLog: labs.some(lab => lab.caps?.net.logStats().truncatedLog) },
  };
})()`;

/** 跑一个场景：必要时整页导航 → 页内跑 → 取截图 / 录屏 / 日志 → 下结论 → 记账，结果推进 run.scenarioResults。 */
async function runScenarioOnce(run, id, i) {
  const {
    opts, lab, cdp, sessionId, canRecordVideo, reportDir, reportRel, APP_DIR,
    llmPlan, metaOf, scenarioResults, cassetteBuckets, netRows, netStats,
  } = run;
  const wantLlm = llmPlan.get(id);
  const widget = opts.widget || metaOf(id).widget;
  if (widget !== run.currentWidget || shouldNavigateForScenario(i, wantLlm, run.currentLlm)) {
    const documentToken = `${i + 1}-${id}`;
    const nextUrl = buildPageUrl(lab.url, {
      llmMode: wantLlm.mode,
      cassette: wantLlm.cassette,
      model: wantLlm.model,
      netGuard: opts.netGuard,
      documentToken,
      runtime: opts.runtime,
      preview: opts.preview, lighting: opts.lighting, widget,
    });
    await cdp.send('Page.navigate', { url: nextUrl }, sessionId);
    await waitForHostReady({
      cdp,
      sessionId,
      timeoutMs: opts.bootTimeoutMs,
      label: `场景 ${id}（第 ${i + 1} 个，llm=${describeLlm(wantLlm)}）前`,
      expectedDocumentToken: documentToken,
    });
    await assertE2eIsolation({ cdp, sessionId });
    run.currentLlm = wantLlm;
    run.currentWidget = widget;
  }
  process.stdout.write(`[e2e] ▶ ${id}${wantLlm.mode === 'off' ? '' : `（llm ${describeLlm(wantLlm)}）`} … `);
  const report = await evalInPage(cdp, sessionId,
    `__inklab.runScenario(${JSON.stringify(id)}, { record: ${canRecordVideo}, download: false, widget: ${JSON.stringify(widget || null)} })`
    + '.then(r => ({ ok: r.ok, summary: r.summary, steps: r.steps, skipped: r.skipped,'
    + ' failure: r.failure || null, recording: r.recording || null, recordingError: r.recordingError || null }))',
    { timeoutMs: opts.scenarioTimeoutMs });
  // 基线比对只回元数据；dataUrl 落盘时逐张分片取（几十张 DPR2 截图塞一条响应会撑爆 CDP 连接）。
  // 比对本身出岔子也不丢整轮：步骤结果照记，截图照样逐张取回落盘。
  const evidenceProblems = [];
  let shotReport = null;
  try {
    shotReport = await evalInPage(cdp, sessionId,
      `__inklab.e2eShotReport(${JSON.stringify(id)}, { includeDataUrls: false })`, { timeoutMs: 60_000 });
  } catch (err) {
    evidenceProblems.push(`截图报告失败：${err && err.message}`);
  }
  const shotList = shotReport ? shotReport.shots : await evalInPage(cdp, sessionId,
    `(() => { const r = __inklab.lastScenario; return r && r.scenarioId === ${JSON.stringify(id)}`
    + ' ? r.shots.map((s) => ({ name: s.name, width: null, height: null })) : []; })()')
    .catch(() => []);

  // Retain runtime and temporal pixel samples with the video as inspectable evidence.
  await mkdir(join(reportDir, id), { recursive: true });
  try {
    const runtimeLog = await evalInPage(cdp, sessionId,
      '(window.__inklab_engineLog || []).map(row => row.level + " " + row.text).join("\\n")');
    await writeFile(join(reportDir, id, 'engine.log'), runtimeLog);
  } catch (err) {
    console.log(`[e2e]   ⚠ 引擎日志没取回来：${err && err.message}`);
  }

  // 截图落盘：报告目录恒写（排障要看图）；--accept 时另写基线 + 元数据（没有 stamp 就不收编）。
  const saved = await saveShots({
    shots: shotList, stamp: shotReport && shotReport.stamp,
    fetchDataUrl: (name) => fetchShotDataUrl(cdp, sessionId, id, name),
    id, reportDir, reportRel, appDir: APP_DIR, accept: opts.accept,
  });
  const shotFiles = saved.files;
  evidenceProblems.push(...saved.problems);

  // 舞台录屏落盘（细节见 pullRecording）。
  const videoFile = await pullRecording({
    cdp, sessionId, report, id, reportDir, reportRel, canRecordVideo,
  });
  if (report.recordingError) console.log(`[e2e]   ⚠ 场景录屏失败：${report.recordingError}`);

  // replay 未命中不能被应用本地兜底掩盖：先取模型账，再给本场下结论。
  const scenarioExchanges = await evalInPage(cdp, sessionId,
    '(__inklab.caps && __inklab.caps.llm) ? __inklab.caps.llm.exchanges : []').catch(() => []);
  const conformance = await evalInPage(cdp, sessionId,
    'typeof __inklab.conformanceReport === "function" ? __inklab.conformanceReport() : { results: [], samples: 0 }')
    .catch(() => ({ results: [], samples: 0 }));
  const verdict = judgeScenario({
    report,
    shotReport,
    accepted: opts.accept,
    llmMode: wantLlm.mode,
    llmExchanges: scenarioExchanges,
    llmExpect: wantLlm.expectOutcomes || null,
    evidenceProblems,
  });
  console.log(verdict.ok ? '✓' : '✗', report.summary);
  if (!verdict.ok) for (const p of verdict.problems) console.log(`[e2e]   ${p}`);
  if (!shotReport) {
    // 比对没做成：问题已在 verdict.problems 里打印过。
  } else if (opts.accept && shotFiles.length) {
    console.log(`[e2e]   基线已收编 ${shotFiles.length} 张（stamp ${shotReport.stamp}）`);
  } else if (shotReport.hasBaselines) {
    console.log(formatReport(shotReport.baseline).split('\n').map((l) => `[e2e]   ${l}`).join('\n'));
  } else if (shotReport.shots.length) {
    console.log(`[e2e]   无截图基线（跑一次 --accept 把 ${shotReport.shots.map((s) => s.name).join('、')} 收为基线）`);
  }

  // 本场的网络账与 LLM 往返账（下一场重载前取，否则记录随能力层一起被丢）。
  const ledger = await evalInPage(cdp, sessionId, NET_LEDGER_EXPR).catch(() => ({ rows: [], stats: {} }));
  const scenarioNet = summarizeNetLog(ledger.rows, ledger.stats);
  netRows.push(...(Array.isArray(ledger.rows) ? ledger.rows : []));
  if (scenarioNet.truncatedLog) netStats.truncatedLog = true;
  if (wantLlm.mode === 'record') {
    // 录像同样要在重载前导出：能力层一重建，这一场录到的条目就没了。
    const cassette = await evalInPage(cdp, sessionId, '__inklab.caps.llm.exportCassette()')
      .catch(() => ({ entries: [] }));
    addToCassetteBucket(cassetteBuckets, { id, meta: metaOf(id), opts, cassette });
  }

  scenarioResults.push({
    id, ok: verdict.ok, problems: verdict.problems,
    steps: report.steps, skipped: report.skipped, failure: report.failure,
    summary: report.summary, stamp: shotReport ? shotReport.stamp : null,
    baseline: shotReport && (shotReport.hasBaselines || opts.accept) ? shotReport.baseline : null,
    shots: shotFiles,
    video: videoFile,
    net: scenarioNet,
    conformance,
    // 本场跑在哪个 LLM 模式下、发生了哪些往返。判「在线路径到底测没测到」就看这两项。
    llm: { ...wantLlm, exchanges: Array.isArray(scenarioExchanges) ? scenarioExchanges : [] },
  });
}

/** 收尾：落录像带、打印账面、写 last-run.json。返回整轮是否全绿。 */
async function finishRun(run) {
  const {
    opts, APP_INPUT, APP_DIR, isAix, llmMode, startedAt, reportDir, manifestInfo,
    scenarioResults, cassetteBuckets, netRows, netStats,
  } = run;
  // record 模式：把录到的 LLM 录像落盘（录像不含请求头，密钥不会跟着走——llm.mjs 保证）。
  const cassettesSaved = await saveCassettes(cassetteBuckets, APP_DIR);
  if (scenarioResults.some((r) => r.llm.mode === 'record') && !cassettesSaved.length) {
    console.log('[e2e] record 模式跑完但一条 LLM 请求都没发生（场景没触发 LLM？）');
  }
  const llmExchanges = scenarioResults.flatMap((r) => r.llm.exchanges.map((e) => ({ scenario: r.id, ...e })));
  const net = summarizeNetLog(netRows, netStats);
  const wsPassed = (net.websocket || []).filter(r => r.decision === 'connect').map(r => ({ origin: new URL(r.url).origin }));
  const outbound = [...new Set([...net.passed, ...wsPassed]
    // eslint-disable-next-line no-restricted-syntax -- 判的是页面真连到了哪些非本机域名（含 IPv6 回环），不是入口的 Host 头校验
    .filter(p => !/^(https?|wss?):\/\/(127\.0\.0\.1|localhost|\[::1\])(:|$)/i.test(p.origin))
    .map(p => p.origin))];
  console.log(`[e2e] 网络账面：fetch ${net.fetchCalls} 次 · 外域挡下 ${net.externalStubs.length} 个域名`
    + `${net.externalStubs.length ? `（${net.externalStubs.map((s) => `${s.origin}×${s.count}`).join('、')}）` : ''}`
    + ` · WS 连接尝试 ${wsPassed.length} 次 · 真放行的非本机域名 ${outbound.length}${outbound.length ? `（${outbound.join('、')}）` : '（零真实外呼）'}`
    + `${net.truncatedLog ? ' · ⚠ 账不完整（日志闸丢过旧条目）' : ''}`);

  // LLM 账面：在线场景到底有没有真的走到模型（replay-hit / live:2xx），未命中了几发。
  const outcomeTally = llmExchanges.reduce((acc, e) => {
    const k = String(e && e.outcome || '?').replace(/^(live|record):\d+$/, '$1:2xx');
    acc[k] = (acc[k] || 0) + 1;
    return acc;
  }, {});
  const onScenarios = scenarioResults.filter((r) => r.llm.mode !== 'off');
  console.log(`[e2e] LLM 账面：在线场景 ${onScenarios.length} / ${scenarioResults.length} 个 · 往返 ${llmExchanges.length} 次`
    + `${Object.keys(outcomeTally).length ? `（${Object.entries(outcomeTally).map(([k, v]) => `${k}×${v}`).join('、')}）` : ''}`);

  const ok = scenarioResults.every((r) => r.ok);
  const runReport = {
    ok, app: APP_INPUT, inputType: isAix ? 'aix' : 'directory', runtime: opts.runtime || null,
    preview: opts.preview, lighting: opts.lighting,
    source: manifestInfo?.source || null,
    runtimeLocks: manifestRuntimeRegistry(manifestInfo).runtimes
      .filter((r) => !opts.runtime || String(opts.runtime).split(',').includes(r.id)),
    startedAt, finishedAt: new Date().toISOString(),
    llm: {
      // 整轮缺省模式；每个场景实际跑的模式在 scenarios[].llm 里（场景可自带声明覆写）。
      defaultMode: llmMode,
      cassette: opts.cassette || null,
      saved: cassettesSaved,
      online: onScenarios.map((r) => r.id),
      offline: scenarioResults.filter((r) => r.llm.mode === 'off').map((r) => r.id),
      outcomes: outcomeTally,
      exchanges: llmExchanges,
    },
    netGuard: opts.netGuard,
    // 「本轮零真实外呼」的留痕：externalStubs = 被闸挡下的域名，passed = 真的放行出去的域名。
    net,
    accepted: opts.accept, scenarios: scenarioResults,
  };
  await writeFile(join(reportDir, 'last-run.json'), JSON.stringify(runReport, null, 2));
  console.log(`[e2e] 报告 ${join(reportDir, 'last-run.json')}`);
  console.log(ok
    ? `[e2e] 通过：${scenarioResults.length} 个场景全绿（在线 ${onScenarios.length} · 离线 ${scenarioResults.length - onScenarios.length}）`
    : '[e2e] 不通过');
  return ok;
}

/**
 * --runtime 里的 lane id 与通道名（latest / daily / studio）→ 本机可用的 lane id。
 * 没写 --runtime 时用服务的默认 lane，让报告里记下的是这次真正跑的那条。
 */
export function resolveRequestedRuntimes(requested, manifestInfo) {
  const registry = manifestRuntimeRegistry(manifestInfo);
  const available = registry.runtimes.map((r) => r.id);
  const { ids, missing } = resolveRuntimeNames(requested, registry);
  if (!ids.length && !missing.length) return { ids: registry.default ? [registry.default] : [], missing: [], available };
  return { ids, missing, available };
}

// ── 主流程 ──────────────────────────────────────────────────────────────

export async function main(argv) {
  let opts;
  try { opts = parseE2eArgs(argv); } catch (err) { console.error(`[e2e] ${err.message}`); process.exit(2); }
  if (!opts.appDir) {
    console.error(USAGE['inklab-e2e']);
    process.exit(2);
  }
  if (typeof WebSocket === 'undefined') {
    console.error('[e2e] 需要 Node ≥ 22（要用自带的全局 WebSocket 连 CDP）');
    process.exit(2);
  }

  const { APP_INPUT, APP_DIR, isAix, llmMode, startedAt, reportDir, reportRel } = await prepareRun(opts);

  let lab = null;
  let chrome = null;
  let cdp = null;
  let profileDir = null;
  let manifestInfo;
  const cleanup = async () => {
    try { cdp?.close(); } catch { /* 收尾尽力 */ }
    if (chrome) {
      chrome.kill('SIGTERM');
      await new Promise((r) => { chrome.once('exit', r); setTimeout(r, 3000); });
    }
    if (profileDir) await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    if (lab) await lab.close().catch(() => {});
  };
  process.on('SIGINT', async () => { await cleanup(); process.exit(130); });

  try {
    await autoUpdateEngines();
    lab = await createInkLabServer({ input: APP_INPUT, port: opts.port, players: opts.players, allowExternal: opts.allowExternal, log: () => {} });
    manifestInfo = await (await fetch(`${lab.url}api/manifest`)).json();
    const requestedRuntime = opts.runtime;
    const { ids: runtimeIds, missing, available: lanes } = resolveRequestedRuntimes(requestedRuntime, manifestInfo);
    if (missing.length) {
      throw new Error(`运行时不可用：${missing.join('、')}（可用：${lanes.join('、')}；`
        + `也可以写通道名 latest / daily / studio）`);
    }
    if (runtimeIds.length) opts.runtime = runtimeIds.join(',');
    const runtimeNote = requestedRuntime && requestedRuntime !== opts.runtime
      ? `${requestedRuntime}→${opts.runtime}` : (opts.runtime || '');
    console.log(`[e2e] 服务 ${lab.url}（${isAix ? 'AIX 发布包' : '源码目录'} · llm=${llmMode}`
      + ` camera=mock bluetooth=mock preview=${opts.preview}`
      + `${opts.preview === 'optical' ? ` lighting=${opts.lighting}` : ''}`
      + `${runtimeNote ? ` runtime=${runtimeNote}` : ''}${opts.cassette ? ` cassette=${opts.cassette}` : ''}）`);

    profileDir = await mkdtemp(join(tmpdir(), 'inklab-e2e-'));
    const chromePath = await findChrome(opts.chrome);
    const launched = await launchChrome({ chromePath, profileDir, headed: opts.headed });
    chrome = launched.child;
    cdp = createCdp(launched.wsUrl);
    await cdp.ready();

    const pageUrl = buildPageUrl(lab.url, {
      llmMode, cassette: opts.cassette, netGuard: opts.netGuard, runtime: opts.runtime,
      preview: opts.preview, lighting: opts.lighting, widget: opts.widget,
    });
    const { targetId } = await cdp.send('Target.createTarget', { url: pageUrl });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

    await waitForHostReady({ cdp, sessionId, timeoutMs: opts.bootTimeoutMs, label: '宿主首次' });
    await assertE2eIsolation({ cdp, sessionId });

    // 舞台录屏能力探测：headless=new 的完整 Chrome 一般都有 MediaRecorder + captureStream。
    // 真缺能力就整轮明确跳过录屏，而不是把 runScenario 交给一个必抛的 start。
    let canRecordVideo = false;
    if (opts.video) {
      canRecordVideo = Boolean(await evalInPage(cdp, sessionId,
        "typeof MediaRecorder === 'function' && typeof HTMLCanvasElement === 'function'"
        + " && typeof HTMLCanvasElement.prototype.captureStream === 'function'").catch(() => false));
      if (!canRecordVideo) {
        console.log('[e2e] 本浏览器缺 MediaRecorder/captureStream，本轮跳过舞台录屏');
      }
    }

    // 要跑哪些场景：默认 = 工程自带的全部；--scenario 点名的话内置的也能跑。
    const available = await evalInPage(cdp, sessionId,
      '__inklab.scenarios.map(s => ({ id: s.id, source: s.source, llm: s.llm || null, widget: s.widget }))');
    let ids = opts.scenarios;
    if (!ids.length) {
      ids = available.filter((s) => s.source === 'project').map((s) => s.id);
      if (!ids.length) {
        throw new Error(`${APP_INPUT} 没有 e2e 场景（e2e/scenarios/*.mjs）。`
          + `可用的内置场景：${available.map((s) => s.id).join('、') || '无'}（用 --scenario 点名跑）`);
      }
    }
    for (const id of ids) {
      if (!available.some((s) => s.id === id)) {
        throw new Error(`没有场景 ${id}。可用：${available.map((s) => s.id).join('、')}`);
      }
    }
    // 每个场景要什么 LLM 模式（命令行显式 > 场景声明 > 整轮缺省，见 resolveScenarioLlm）。
    const metaOf = (id) => available.find((s) => s.id === id) || { id };
    const llmPlan = new Map(ids.map((id) => [id, resolveScenarioLlm(metaOf(id), opts, llmMode)]));
    for (const [id, cfg] of llmPlan) {
      if (cfg.mode === 'replay' && !cfg.cassette) {
        throw new Error(`场景 ${id} 要 llm=replay 但没有录像：在场景里声明 llm.cassette，或用 --cassette 指一份。`);
      }
    }
    const onIds = ids.filter((id) => llmPlan.get(id).mode !== 'off');
    console.log(`[e2e] 场景 ${ids.length} 个：${ids.map((id) => {
      const cfg = llmPlan.get(id);
      return cfg.mode === 'off' ? id : `${id}[${cfg.mode}]`;
    }).join('、')}`);
    console.log(`[e2e] LLM 覆盖：在线 ${onIds.length} 个 · 离线 ${ids.length - onIds.length} 个`);

    // ── 逐场景跑。场景之间必须整页导航：只重建 InkView 时，ink_web/glue 会跨实例复用
    //    Web Bluetooth device/service/characteristic wrapper，旧实例的懒 teardown 可污染新场景。
    //    新 document 同时重建 glue、能力层和模拟器；LLM 配置随 URL 恢复。
    const run = {
      opts, APP_INPUT, APP_DIR, isAix, llmMode, startedAt, reportDir, reportRel,
      lab, cdp, sessionId, manifestInfo, canRecordVideo, llmPlan, metaOf,
      scenarioResults: [],
      // record 模式下每个场景录到的条目按**目标录像带**归堆（能力层随重载重建，跑完再导只剩最后一场）。
      cassetteBuckets: new Map(),
      netRows: [],
      netStats: { truncatedLog: false },
      // 首次装载用的是 buildPageUrl 里的整轮缺省；第一个场景若配置不同也要换到对应 URL。
      currentWidget: opts.widget,
      currentLlm: { mode: llmMode, cassette: llmMode === 'replay' ? (opts.cassette || null) : null, model: null },
    };
    for (const [i, id] of ids.entries()) {
      if (cdp.closed) {
        // 连接断了后面的场景跑不了；记成失败照样写 last-run.json，已落盘的截图/录屏/日志都留着。
        run.scenarioResults.push({
          id, ok: false, problems: ['没跑：DevTools 连接已断开'], steps: [], skipped: 0, failure: null,
          summary: '未执行', stamp: null, baseline: null, shots: [], video: null, net: summarizeNetLog([]),
          conformance: { results: [], samples: 0 }, llm: { ...llmPlan.get(id), exchanges: [] },
        });
        continue;
      }
      await runScenarioOnce(run, id, i);
    }
    const ok = await finishRun(run);
    await cleanup();
    process.exit(ok ? 0 : 1);
  } catch (err) {
    console.error(`[e2e] 失败：${err && err.message}`);
    await cleanup();
    process.exit(1);
  }
}