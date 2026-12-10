// serve-llm.mjs — 宿主的 LLM 转发：配置怎么来、页面拿到什么、/llm/chat/completions 怎么转。
//
// 配置：环境变量 > llm.local.json（不入库的本地档）。密钥有两种来路：apiKey 字面量（只该用环境变量），
// 或 apiKeyFile 指向仓库外的密钥文件（起服务时现读）——让「配置常驻、密钥不进仓库树」两件事同时成立。
// requestDefaults 只来自本地档：给上游请求体**补缺失字段**用的厂商参数
// （例如思考型模型要 `enable_thinking:false` 才能赶上应用自己的生成超时闸）。
//
// 转发路由的入口校验见 allowedLlmOrigin 与 handle：Host、跨站这些所有路由共用的校验在 serve.mjs。

import { readFile } from 'node:fs/promises';

import { LLM_LOCAL_CONFIG_PATH } from './paths.mjs';
import { deny } from './serve-static.mjs';

export const LLM_ROUTE = '/llm/chat/completions';

/**
 * LLM 配置的环境变量口（密钥绝不写进仓库或代码字面量），原样透传给宿主页面。
 * 服务只绑 127.0.0.1、校验 Host、且 /api/manifest 无 CORS 头——别的 origin 的页面读不到这份响应。
 * apiKey 会随 manifest 交给宿主页面：发 LLM 请求的是页面里的引擎，没有这把密钥它就带不上 Authorization。
 */
export function llmEnvConfig(env = {}) {
  const pick = (k) => (typeof env[k] === 'string' && env[k].trim() ? env[k].trim() : null);
  return {
    endpoint: pick('INKLAB_LLM_ENDPOINT'),
    model: pick('INKLAB_LLM_MODEL'),
    apiKey: pick('INKLAB_LLM_API_KEY'),
    apiKeyFile: pick('INKLAB_LLM_API_KEY_FILE'),
  };
}

/**
 * 合并 LLM 配置：环境变量 > `llm.local.json`（不入库的本地档）。纯函数；密钥文件的读取在 createLlmProxy 里做。
 */
export function mergeLlmConfig(envCfg = {}, fileCfg = {}) {
  const pick = (a, b) => {
    if (typeof a === 'string' && a.trim()) return a.trim();
    if (typeof b === 'string' && b.trim()) return b.trim();
    return null;
  };
  const defaults = fileCfg.requestDefaults;
  return {
    endpoint: pick(envCfg.endpoint, fileCfg.endpoint),
    model: pick(envCfg.model, fileCfg.model),
    apiKey: pick(envCfg.apiKey, fileCfg.apiKey),
    apiKeyFile: pick(envCfg.apiKeyFile, fileCfg.apiKeyFile),
    requestDefaults: defaults && typeof defaults === 'object' && !Array.isArray(defaults)
      && Object.keys(defaults).length ? defaults : null,
  };
}

/**
 * 把 requestDefaults 补进请求体 JSON：**只补缺失的键，引擎显式写了的字段绝不覆盖**——
 * 这是「宿主级厂商参数」与「篡改被调试对象行为」的分界线。解不出 JSON 就原样返回。
 */
export function fillRequestDefaults(bodyText, defaults) {
  if (!defaults || typeof defaults !== 'object') return bodyText;
  let parsed;
  try { parsed = JSON.parse(bodyText); } catch { return bodyText; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return bodyText;
  let touched = false;
  for (const [k, v] of Object.entries(defaults)) {
    if (!(k in parsed)) { parsed[k] = v; touched = true; }
  }
  return touched ? JSON.stringify(parsed) : bodyText;
}

/**
 * LLM 转发路由允许跨域调用的 Origin：只有宿主页面自己（同端口的 127.0.0.1 / localhost）。
 * 页面在 127.0.0.1 上、转发路由按 localhost 访问（见 manifest 的注释），所以两个名字都认。
 */
export function allowedLlmOrigin(origin, host) {
  const port = /:(\d+)$/.exec(host || '');
  const suffix = port ? `:${port[1]}` : '';
  return origin === `http://127.0.0.1${suffix}` || origin === `http://localhost${suffix}`;
}

/**
 * 起服务时解析一次配置（含密钥文件），返回这条路由的全部对外面。
 *
 * @param {object} opts
 * @param {object} [opts.env]  环境变量来源（默认空：只看 llm.local.json）
 * @param {(line:string) => void} [opts.log]
 * @returns {Promise<{
 *   summary: string|null,
 *   manifest: (port:number) => {endpoint:string|null, model:string|null, apiKey:string|null},
 *   handle: (req:object, res:object) => Promise<boolean>,
 * }>}
 *   summary 给 CLI 打启动日志用的脱敏摘要（密钥本体不出这个模块）；
 *   manifest 是页面拿到的 llm 块；handle 处理 LLM_ROUTE 上的请求，不归它管的方法返回 false。
 */
export async function createLlmProxy({ env = {}, log = () => {} } = {}) {
  let llm = llmEnvConfig(env);
  try {
    llm = mergeLlmConfig(llm, JSON.parse(await readFile(LLM_LOCAL_CONFIG_PATH, 'utf8')));
  } catch { /* 没有本地配置档就只看环境变量 */ }
  if (!llm.apiKey && llm.apiKeyFile) {
    try {
      llm.apiKey = (await readFile(llm.apiKeyFile, 'utf8')).trim() || null;
    } catch (err) {
      log(`[inklab] LLM 密钥文件读不到（${llm.apiKeyFile}）：${err && err.message}`);
    }
  }
  if (llm.endpoint && !/\/chat\/completions\/?$/.test(llm.endpoint)) {
    log(`[inklab] 提醒：LLM endpoint 要写完整的 chat-completions URL（引擎不拼路径）：${llm.endpoint}`);
  }

  return {
    summary: llm.endpoint
      ? `${llm.endpoint}${llm.model ? ` · ${llm.model}` : ''} · 密钥${llm.apiKey ? '已载入' : '缺失'}`
      : null,

    // 页面只需要这三样；apiKeyFile 是服务端自己的事，不透传。
    // 配了 requestDefaults 就让页面走本机 /llm 转发路由（补厂商参数）。
    // 域名刻意用 localhost 而不是页面同源的 127.0.0.1：引擎对**同源** endpoint
    // 不发请求（实测 getConfig 之后 POST 无影无踪），换个 host 字符串就通。
    manifest: (port) => ({
      endpoint: llm.endpoint
        ? (llm.requestDefaults ? `http://localhost:${port}${LLM_ROUTE}` : llm.endpoint)
        : null,
      model: llm.model,
      apiKey: llm.apiKey,
    }),

    // LLM 转发：把 requestDefaults 补进请求体后转给真上游，流式原样回传。
    // Authorization 从引擎的请求原样带过去——本路由不持有也不注入密钥。
    // 页面按 localhost 访问本路由（见 manifest 注释），对 127.0.0.1 的页面是跨域，
    // 要应付浏览器的 CORS 预检。只放行宿主页面自己的 Origin——放开成 * 的话，随便哪个网页都能
    // 借用户的机器去调用户配置的上游。没有 Origin 的是非浏览器客户端（curl 之类），不归 CORS 管。
    async handle(req, res) {
      const origin = req.headers.origin;
      if (origin && !allowedLlmOrigin(origin, req.headers.host)) { deny(res, 'origin'); return true; }
      const cors = origin ? {
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'POST, OPTIONS',
        // 按预检请求声明的头原样回。Fetch 标准（CORS-preflight fetch）规定 * 不覆盖 Authorization，
        // 实测 Chrome 155 放得更宽，别的浏览器未必；原话回不依赖这一点。此时 Origin 已经验过了。
        'access-control-allow-headers': req.headers['access-control-request-headers'] || 'authorization, content-type',
        vary: 'origin',
      } : {};
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        res.end();
        return true;
      }
      if (req.method !== 'POST') return false;
      if (!llm.endpoint) {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', ...cors });
        res.end('LLM 未配置');
        return true;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = fillRequestDefaults(Buffer.concat(chunks).toString('utf8'), llm.requestDefaults);
      try {
        const upstream = await fetch(llm.endpoint, {
          method: 'POST',
          headers: {
            'content-type': req.headers['content-type'] || 'application/json',
            ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
          },
          body,
        });
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') || 'application/json',
          'cache-control': 'no-store',
          ...cors,
        });
        if (upstream.body) for await (const chunk of upstream.body) res.write(chunk);
        res.end();
      } catch (err) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', ...cors });
        res.end(`LLM 上游失败：${err && err.message}`);
      }
      return true;
    },
  };
}
