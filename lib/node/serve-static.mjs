// serve-static.mjs — 宿主服务的文件路由：URL 前缀 → 哪个根目录、路径怎么防穿越、什么 MIME。
//
//   /app/*                 被调工程快照里的文件（源码目录或发布态 .aix）
//   /project-scenarios/*   被调工程自带的 e2e 场景（<app>/e2e/scenarios/）
//   /runtimes/<id>/*       命名运行时 lane 的 glue 与 wasm
//   /engine/*              默认 lane（旧入口，兼容）
//   /host/lib/*            lib/ 下的纯逻辑，与单测跑的是同一份文件；lib/node/ 不下发给浏览器
//   /host/*                宿主自身的脚本与页面
//   /scenarios/*           内置场景脚本
//
// 哪些请求能进来（Host、跨站、LLM 的 Origin）不在这里管：入口校验在 serve.mjs，LLM 的在 serve-llm.mjs。

import { readFile } from 'node:fs/promises';
import { join, relative, resolve, extname, sep } from 'node:path';

import { ROOT } from './paths.mjs';

const HOST_DIR = join(ROOT, 'host');
// lib 只有一份真相：宿主页面按 /host/lib/* 取，单测按相对路径取，跑的是同一个文件。
// 早先是往 host/ 拷一份副本，两份必然漂移——宿主跑的和测试跑的不是同一个文件就白测了。
const LIB_DIR = join(ROOT, 'lib');
const SCENARIOS_DIR = join(ROOT, 'scenarios');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm', '.css': 'text/css; charset=utf-8',
  '.ink': 'text/plain; charset=utf-8', '.wxss': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ttf': 'font/ttf', '.otf': 'font/otf',
};

/** 目录穿越防护：任何 /app/../.. 之类的路径一律拒绝；畸形的百分号编码同样当越界处理，不往外抛。 */
export function safeJoin(root, urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  const p = resolve(root, '.' + decoded);
  return p === root || p.startsWith(root + sep) ? p : null;
}

/** 入口校验不通过：403，原因写进响应体（只放校验名，不放内部细节）。 */
export function deny(res, why) {
  res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(`forbidden: ${why}`);
}

export function sendJson(res, value) {
  res.writeHead(200, { 'content-type': MIME['.json'], 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function sendFile(res, abs) {
  try {
    const body = await readFile(abs);
    res.writeHead(200, {
      'content-type': MIME[extname(abs).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store', // 改一行刷新即生效
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

function sendBody(res, body, path) {
  if (body == null) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'content-type': MIME[extname(path).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  res.end(typeof body === 'string' ? body : Buffer.from(body));
}

/** 宿主页面（host/ 下的 .html）。 */
export function sendHostPage(res, name) {
  return sendFile(res, join(HOST_DIR, name));
}

/**
 * 按上面的前缀表服务一个文件请求。
 * @param {object} ctx
 * @param {object} ctx.project   createProjectSource 的返回值（/app、/project-scenarios 读它的当前快照）
 * @param {{default:string, roots:Map<string,string>}} ctx.runtimes 本机有缓存的 lane 的根目录
 * @returns {Promise<boolean>} 路径落在前缀表里（已经答复，含 404/403）为 true；不认识的前缀为 false，由调用方收尾
 */
export async function serveFiles(res, path, { project, runtimes }) {
  if (path.startsWith('/app/')) {
    const rel = path.slice('/app/'.length);
    sendBody(res, await project.read(rel), rel);
    return true;
  }
  if (path.startsWith('/project-scenarios/')) {
    const rel = `e2e/scenarios/${path.slice('/project-scenarios/'.length)}`;
    sendBody(res, await project.read(rel), rel);
    return true;
  }
  if (path.startsWith('/runtimes/')) {
    const match = /^\/runtimes\/([^/]+)\/(.+)$/.exec(path);
    const root = match && runtimes.roots.get(match[1]);
    if (!root) { res.writeHead(404); res.end('runtime not available'); return true; }
    const abs = safeJoin(root, `/${match[2]}`);
    if (!abs) { res.writeHead(403); res.end('forbidden'); return true; }
    await sendFile(res, abs);
    return true;
  }
  for (const [prefix, root] of [
    ['/host/lib/', LIB_DIR], ['/host/', HOST_DIR], ['/scenarios/', SCENARIOS_DIR],
    ['/engine/', runtimes.roots.get(runtimes.default)],
  ]) {
    if (!path.startsWith(prefix)) continue;
    if (!root) { res.writeHead(404); res.end('not found'); return true; }
    const abs = safeJoin(root, path.slice(prefix.length - 1));
    if (!abs) { res.writeHead(403); res.end('forbidden'); return true; }
    // lib/node/ 只在 Node 里跑，不下发给浏览器（macOS 默认大小写不敏感，所以按小写比）。
    if (root === LIB_DIR && relative(root, abs).split(sep)[0].toLowerCase() === 'node') {
      res.writeHead(404); res.end('not found'); return true;
    }
    await sendFile(res, abs);
    return true;
  }
  return false;
}
