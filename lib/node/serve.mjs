// serve.mjs — InkLab 本地宿主：把引擎、工程源码和宿主页面拼在一个静态服务上。
//
//   npm start -- fixtures/cap-probe-app
//   npm start -- fixtures/minimal.aix
//   npm start -- <dir|package.aix> --compare-with <dir|package.aix>
//
// 路由：
//   /                 宿主页面（玩家数 > 1 时是多玩家页）；/device 是 USB 真机工作台
//   /api/manifest     bundle 文件清单 + 预检结果 + e2e 资产清单 + LLM 环境配置
//   /api/watch        SSE：被调工程目录一有变化就推一条，宿主据此热重载（serve-watch.mjs）
//   /api/device/*     USB 真机接口（device-http.mjs）
//   /llm/chat/completions  LLM 转发：按 llm.local.json 的 requestDefaults 补缺失字段后转真上游（serve-llm.mjs）
//   其余是文件路由：/app/*、/project-scenarios/*、/runtimes/<id>/*、/host/*、/scenarios/*（serve-static.mjs）
//
// 所有路由先过同一道入口校验：Host 必须是回环名（挡 DNS 重绑定），跨站的子资源请求一律拒绝；
// LLM 转发路由另有 Origin 白名单（见 serve-llm.mjs）。
//
// 本文件只做装配：读工程与运行时清单、把各部分接成一个 http 服务、命令行入口。
// 顶层只有定义，跑服务的副作用都在 createInkLabServer()/main() 里——这样 __tests__ 能
// import 本文件里的纯逻辑而不会顺手起一个服务器；e2e runner 则用
// createInkLabServer 在自己进程里嵌一个服务。命令行入口是 bin/inklab.mjs。

import { createServer } from 'node:http';
import { readAppConfig } from './app-config.mjs';
import { playerCount } from '../multiplayer.mjs';
import { buildManifest, validateManifest } from '../bundle.mjs';
import { createProjectSource, diffProjectSnapshots } from './project-source.mjs';
import { sha256Hex } from './hash.mjs';
import { matchDeviceRuntime, resolveRuntimeAliases, resolveRuntimeId } from '../runtime-lock.mjs';
import { createDeviceHandler } from './device-http.mjs';
import { createDeviceService } from './device-service.mjs';
import { laneIsCached, laneRoot, readRuntimeRegistry } from './engine-store.mjs';
import { autoUpdateEngines } from './engine-update.mjs';
import { USAGE } from './cli-meta.mjs';
import { isLoopbackHost } from './loopback.mjs';
import { LLM_ROUTE, createLlmProxy } from './serve-llm.mjs';
import { deny, sendHostPage, sendJson, serveFiles } from './serve-static.mjs';
import { createHotReload } from './serve-watch.mjs';

export function parseArgs(argv) {
  const rest = [];
  const opts = { port: 8788, open: false, compareWith: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port') { opts.port = Number(argv[i + 1]); i += 1; } else if (a === '--open') opts.open = true;
    else if (a === '--compare-with') { opts.compareWith = argv[i + 1]; i += 1; }
    else if (a === '--allow-external') {
      const pattern = argv[++i];
      if (!pattern || pattern.startsWith('--')) throw new Error('--allow-external 需要 URL 模式');
      (opts.allowExternal ||= []).push(pattern);
    }
    else if (a === '--players') { opts.players = playerCount(argv[++i]); }
    else if (a === '--device') opts.device = true;
    else if (a === '--serial') { opts.serial = argv[i + 1]; i += 1; }
    else if (a === '--device-output') { opts.deviceOutput = argv[i + 1]; i += 1; }
    else rest.push(a);
  }
  opts.input = rest[0];
  return opts;
}

/**
 * 把工程文件清单（createProjectSource 给出的相对路径）分拣成「进引擎 bundle 的」与「e2e 资产」。
 * e2e 目录的口径钉死在这里：scenarios 只认顶层 .mjs（测试文件不算场景），
 * cassettes 只认 .json，baselines 认 .png 与它的 .json 元数据。
 */
export function partitionAppFiles(relPaths, { published = false } = {}) {
  const all = (relPaths || []).map((p) => String(p).replace(/\\/g, '/'));
  const notTest = (p) => !/\.test\.mjs$/.test(p);
  return {
    // 发布包是事实源：包里有哪些字节就原样交给 openBundle，不能再套一次源码排除表。
    manifest: published ? [...new Set(all)].sort() : buildManifest(all),
    e2eScenarios: all.filter((p) => /^e2e\/scenarios\/[^/]+\.mjs$/.test(p) && notTest(p)).sort(),
    e2eCassettes: all.filter((p) => /^e2e\/cassettes\/[^/]+\.json$/.test(p)).sort(),
    e2eBaselines: all.filter((p) => /^e2e\/baselines\/.+\.(png|json)$/i.test(p)).sort(),
    e2eTraces: all.filter((p) => /^e2e\/traces\/[^/]+\.json$/.test(p)).sort(),
  };
}

/**
 * 读清单、看哪些 lane 本机有缓存，并在这些 lane 里算通道名（latest / daily / studio）。
 * 默认 lane 依次看：INKLAB_RUNTIME → 应用 inklab.config.json 的 runtime → 本机可用的 latest。
 */
async function loadRuntimeRegistry(log, env = process.env, projectRuntime = '') {
  const registry = await readRuntimeRegistry();
  const runtimes = [];
  const roots = new Map();
  for (const runtime of registry.runtimes) {
    const root = laneRoot(runtime);
    const available = await laneIsCached(root);
    runtimes.push({ ...runtime, available });
    if (available) roots.set(runtime.id, root);
  }
  const available = runtimes.filter((r) => r.available);
  if (!available.length) {
    throw new Error('还没取任何运行时。先跑：inklab-engine');
  }
  const aliases = resolveRuntimeAliases(available);
  let defaultId = aliases.latest ?? available[0].id;
  const fromEnv = String(env.INKLAB_RUNTIME || '').trim();
  const [requested, origin] = fromEnv ? [fromEnv, 'INKLAB_RUNTIME'] : [String(projectRuntime || '').trim(), 'inklab.config.json 的 runtime'];
  if (requested) {
    const id = resolveRuntimeId(requested, { runtimes: available, aliases });
    if (id) defaultId = id;
    else log(`[inklab] ${origin}=${requested} 不是本机可用的 lane 或通道名，忽略；本次默认用 ${defaultId}`);
  } else if (defaultId !== registry.default) {
    const lane = registry.runtimes.find((r) => r.id === registry.default);
    const how = lane.cacheOnly ? 'cache-only 历史 lane，无法下载' : `inklab-engine ${lane.id} 可拉取`;
    log(`[inklab] 默认运行时 ${lane.id} 本机没有缓存（${how}），本次默认用 ${defaultId}`);
  }
  return { schemaVersion: 1, default: defaultId, aliases, runtimes, roots };
}

/**
 * 起一个 InkLab 宿主服务（可嵌入：e2e runner 在自己进程里用它，CLI 的 main() 也用它）。
 *
 * @param {object} opts
 * @param {string} [opts.input]  被调源码目录或 .aix（绝对或相对 cwd）
 * @param {string} [opts.appDir] input 的旧名。下游产品仓库的脚本仍在这样调用（`createInkLabServer({ appDir, port: 0 })`），别删
 * @param {string} [opts.compareWith] 可选的第二工程源，只做内容差分，不执行
 * @param {number} [opts.port]  0 = 随机空闲端口（e2e 用）
 * @param {object} [opts.env]   环境变量来源，默认 process.env（llm 配置与 appId 从这里取）
 * @param {(line:string) => void} [opts.log]
 * @returns {Promise<{server:object, port:number, url:string, input:string, watching:boolean, close:() => Promise<void>}>}
 */
export async function createInkLabServer({
  input, appDir, compareWith = null, port = 8788, env = process.env, log = () => {},
  device = false, serial = '', deviceOutput, deviceService, allowExternal = [], players = 1,
} = {}) {
  const project = await createProjectSource(input || appDir);
  players = playerCount(players);
  const configDir = project.type === 'directory' ? project.path : null;
  const appConfig = await readAppConfig(configDir, allowExternal);
  const storageNamespace = 'inklab-' + sha256Hex(project.path).slice(0, 16);
  const comparison = compareWith ? await createProjectSource(compareWith) : null;
  const runtimeRegistry = await loadRuntimeRegistry(log, env, appConfig.runtime);
  // 真机报的 Ink 版本 → 本机可用的最接近 lane（「真机 + 模拟器」并排时，模拟器默认用它）。
  const runtimeMatcher = (version) => matchDeviceRuntime(version, runtimeRegistry.runtimes.filter((r) => r.available));
  let listeningPort = 0;
  const devices = deviceService || createDeviceService({ appDir: project.path, enabled: device,
    serial, ...(deviceOutput ? { outputDir: deviceOutput } : {}), agentConfig: appConfig.device || {}, runtimeMatcher, log,
    hostPort: () => listeningPort });
  const handleDevice = createDeviceHandler(devices);
  const firstSnapshot = project.snapshot();
  if (!firstSnapshot.files['app.json']) {
    throw new Error(`${project.path} 里没有 app.json，看着不像 AIUI 工程或合法 .aix`);
  }

  const llm = await createLlmProxy({ env, log });

  const hotReload = createHotReload({
    project,
    log,
    onChange: () => {
      if (project.type === 'directory' && devices.sourceChanged?.()) log('[inklab] 保存即推送：排队推到真机');
    },
  });

  // 每个请求一条独立的 async 链：任何一处抛错都只该让这一个请求失败。
  // async 回调里的拒绝没人接，Node 会把整个进程带走——畸形的百分号编码、
  // 工程目录被删后刷新页面，都能让服务当场退出。
  const handleRequest = async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;

    // 所有路由共用的入口校验。LLM 转发路由例外于跨站检查：页面在 127.0.0.1、转发路由按
    // localhost 访问，浏览器看它是跨站，所以它改用 serve-llm.mjs 里的 Origin 白名单。
    if (!isLoopbackHost(req.headers.host)) return deny(res, 'host');
    const isLlmRoute = path === LLM_ROUTE;
    // 跨站的子资源请求（<script src>、<img>、fetch）一律拒；顶层导航放行——
    // 用户在别的网页里点一个 http://127.0.0.1:8788 的链接打开宿主，读不到任何东西，也没理由拦。
    if (!isLlmRoute && req.headers['sec-fetch-site'] === 'cross-site'
      && req.headers['sec-fetch-mode'] !== 'navigate') return deny(res, 'cross-site');

    if (await handleDevice(req, res, url)) return undefined;
    if (path === '/device' || path === '/device/') return sendHostPage(res, 'device.html');

    if (path === '/' || path === '/index.html') {
      let count;
      try {
        count = playerCount(url.searchParams.get('players') ?? players);
      } catch (err) {
        // 参数是调用方给的：不合法就如实说是 400 并带上原因，别落进下面兜底的 500「internal error」。
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(err.message);
        return undefined;
      }
      return sendHostPage(res, count > 1 && !url.searchParams.has('player') ? 'players.html' : 'index.html');
    }

    if (path === '/api/watch') {
      hotReload.connect(req, res);
      return undefined;
    }

    if (path === '/api/manifest') {
      const sourceSnapshot = await project.refresh();
      const parts = partitionAppFiles(sourceSnapshot.paths, { published: project.type === 'aix' });
      const appJsonText = typeof sourceSnapshot.files['app.json'] === 'string'
        ? sourceSnapshot.files['app.json'] : null;
      const problems = validateManifest(parts.manifest, appJsonText);
      const source = project.describe();
      let compare = null;
      if (comparison) {
        const other = await comparison.refresh();
        compare = {
          source: comparison.describe(),
          files: diffProjectSnapshots(sourceSnapshot, other),
        };
      }
      const publicRuntimes = runtimeRegistry.runtimes.map(({ cacheDir: _cacheDir, glueUrl: _glueUrl, wasmUrl: _wasmUrl, ...runtime }) => runtime);
      const defaultRuntime = publicRuntimes.find((r) => r.id === runtimeRegistry.default)
        || publicRuntimes.find((r) => r.available);
      return sendJson(res, {
        config: { ...await readAppConfig(configDir, allowExternal), players, storageNamespace },
        source,
        compare,
        appId: env.INKLAB_APP_ID || 'inklab-local',
        manifest: parts.manifest,
        problems,
        engine: {
          version: defaultRuntime?.engineVersion || null,
          build: defaultRuntime?.engineBuild || null,
          wasmSha256: defaultRuntime?.wasmSha256 || null,
        },
        runtimeDefault: runtimeRegistry.default,
        runtimeAliases: runtimeRegistry.aliases,
        runtimes: publicRuntimes,
        e2e: {
          scenarios: parts.e2eScenarios,
          cassettes: parts.e2eCassettes,
          baselines: parts.e2eBaselines,
          traces: parts.e2eTraces,
        },
        llm: llm.manifest(server.address().port),
      });
    }

    if (isLlmRoute && await llm.handle(req, res)) return undefined;
    if (await serveFiles(res, path, { project, runtimes: runtimeRegistry })) return undefined;

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return undefined;
  };
  const server = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      log(`[inklab] 请求失败 ${req.method} ${req.url}：${err && err.message}`);
      // 细节只进日志（里面可能有本机路径）；响应头已经发出去就只能直接收尾。
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      if (!res.writableEnded) res.end('internal error');
    });
  });
  // 唯一的 WebSocket 入口：真机「模拟 IMU」实时调试包经 adb reverse 连回来。其他 upgrade 一律拒绝。
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/device/imu/live/') && devices.imu?.upgrade) devices.imu.upgrade(req, socket, head, url);
    else socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => { server.off('error', rejectListen); resolveListen(); });
  });
  const actualPort = server.address().port;
  listeningPort = actualPort;

  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/`,
    deviceUrl: `http://127.0.0.1:${actualPort}/device`,
    input: project.path,
    sourceType: project.type,
    watching: hotReload.watching,
    // 给 CLI 打启动日志用的脱敏摘要——密钥本体不出 serve-llm.mjs
    llmSummary: llm.summary,
    async close() {
      await devices.close();
      hotReload.close();
      await new Promise((r) => { server.close(() => r()); });
    },
  };
}

export async function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (error) { console.error(error.message); process.exit(1); }
  if (!opts.input) {
    console.error(USAGE.inklab);
    process.exit(1);
  }

  await autoUpdateEngines();
  let lab;
  try {
    lab = await createInkLabServer({ input: opts.input, compareWith: opts.compareWith, port: opts.port, players: opts.players, allowExternal: opts.allowExternal,
      device: opts.device, serial: opts.serial, deviceOutput: opts.deviceOutput, log: (l) => console.log(l) });
  } catch (err) {
    console.error(`[inklab] ${err && err.message}`);
    process.exit(1);
  }

  console.log(`[inklab] 工程 ${lab.input}（${lab.sourceType === 'aix' ? '发布包' : '源码目录'}）`);
  console.log(`[inklab] 打开 ${lab.url}`);
  if (opts.device) console.log(`[inklab] USB 真机工作台 ${lab.deviceUrl}（手动打开一次 AIUI 应用后执行场景）`);
  if (opts.device) console.log(`[inklab] 真机 + 模拟器联调 ${lab.deviceUrl}?simulator=1`);
  else console.log(`[inklab] 真机：工作台切到「USB 真机」（${lab.deviceUrl}），连着眼镜就自动选上`);
  if (lab.llmSummary) console.log(`[inklab] LLM ${lab.llmSummary}（页面缺省 live，可用 ?llm=off 关掉）`);
  console.log(`[inklab] 热重载 ${lab.watching ? '已开（改源码即自动重跑装载）' : '不可用（手动点「重载工程」）'}。Ctrl+C 退出。`);
  if (opts.open) {
    const { spawn } = await import('node:child_process');
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
    spawn(cmd, [opts.device ? lab.deviceUrl : lab.url], { stdio: 'ignore', detached: true }).unref();
  }

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await lab.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
