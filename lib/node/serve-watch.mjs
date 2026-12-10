// serve-watch.mjs — 热重载：被调工程目录一有变化就推一条 SSE，宿主页面据此重新装载。
//
//   fs.watch → shouldIgnoreWatchPath（哪些变化不算）→ createChangeBatcher（攒成一批）→ SSE 客户端
//
// 对外只有 createHotReload：serve.mjs 把 /api/watch 的请求交给 connect，关服务时 close。

import { watch } from 'node:fs';
import { sep } from 'node:path';

/** 热重载去抖的默认参数：一次保存往往连发好几条 fs 事件，攒够安静期再推一条。 */
export const WATCH_DEBOUNCE_MS = 200;
/** 但也不能无限攒：编辑器连续写盘时 trailing 去抖会一直被顶掉，超过这个上限强制推一次。 */
export const WATCH_MAX_WAIT_MS = 1000;

/**
 * 把一串文件变化事件攒成一批。**这是热重载唯一的正确性要害**：
 * 不去抖，一次「保存」就会触发好几次整包重载（fs.watch 对一次写盘常发 rename+change 两条以上，
 * 编辑器的原子替换更多），重载又会重启引擎——十次重载里九次是在跟自己赛跑。
 *
 * 语义：trailing 去抖（每来一条重新计时），但从**第一条**算起最多等 maxWaitMs 就强制推一次，
 * 免得「一直在写」的编辑器把 flush 无限期顶掉。
 *
 * 定时器全靠注入，所以单测能用假钟一拍一拍地断言，不需要真的等。
 *
 * @param {object} opts
 * @param {(paths:string[]) => void} opts.onFlush 攒好一批后调一次，参数是去重后的相对路径
 * @param {number} [opts.delayMs]
 * @param {number} [opts.maxWaitMs]
 * @param {(fn:Function, ms:number) => any} [opts.setTimeout]
 * @param {(handle:any) => void} [opts.clearTimeout]
 * @param {() => number} [opts.now]
 */
export function createChangeBatcher({
  onFlush,
  delayMs = WATCH_DEBOUNCE_MS,
  maxWaitMs = WATCH_MAX_WAIT_MS,
  setTimeout: setT = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: clearT = (h) => globalThis.clearTimeout(h),
  now = () => Date.now(),
} = {}) {
  if (typeof onFlush !== 'function') throw new TypeError('createChangeBatcher 需要 onFlush');
  const pending = new Set();
  let timer = null;
  let firstAt = 0;

  const flush = () => {
    if (timer !== null) { clearT(timer); timer = null; }
    if (pending.size === 0) return;
    const paths = [...pending];
    pending.clear();
    firstAt = 0;
    onFlush(paths);
  };

  return {
    /** 收一条变化。返回当前批次里的文件数，方便调用方打日志。 */
    push(path) {
      if (path) pending.add(String(path));
      if (firstAt === 0) firstAt = now();
      const waited = now() - firstAt;
      if (waited >= maxWaitMs) { flush(); return 0; }
      if (timer !== null) clearT(timer);
      // 攒到上限就别再往后顺延了，掐着 maxWaitMs 触发。
      timer = setT(flush, Math.min(delayMs, Math.max(0, maxWaitMs - waited)));
      return pending.size;
    },
    /** 手动推一批（关服务时用，别把最后一批丢了）。 */
    flush,
    pending: () => [...pending],
    stop() { if (timer !== null) { clearT(timer); timer = null; } pending.clear(); firstAt = 0; },
  };
}

/**
 * 哪些文件变化不该触发整包重载。除编辑器临时文件外，e2e 的录像/基线/报告也要拦：
 * 它们是跑测过程的读写物，e2e 跑完写报告若触发重载，宿主会在两个场景之间白白重启引擎。
 * e2e/scenarios/ 例外——改场景脚本就该重载（宿主重载时会重新 import 场景清单）。
 */
export function shouldIgnoreWatchPath(rel) {
  const p = String(rel);
  if (/(^|\/)\.|~$|\.swp$|\.tmp$|___jb_/.test(p)) return true;
  if (/(^|\/)e2e(\/|$)/.test(p) && !/(^|\/)e2e\/scenarios(\/|$)/.test(p)) return true;
  return false;
}

/**
 * 盯住工程、把变化推给连着 /api/watch 的宿主页面。
 *
 * @param {object} opts
 * @param {object} opts.project  createProjectSource 的返回值（path / type / watchPath / watchRecursive / describe）
 * @param {(line:string) => void} opts.log
 * @param {(paths:string[]) => void} [opts.onChange] 每批变化在推给页面之前调一次（真机的「保存即推送」挂在这里）
 * @returns {{watching: boolean, connect: (req:object, res:object) => void, close: () => void}}
 *   watching 为 false 表示 fs.watch 起不来（服务照跑，只是没有热重载）。
 */
export function createHotReload({ project, log, onChange }) {
  const clients = new Set();
  let changeSeq = 0;
  const batcher = createChangeBatcher({
    onFlush(paths) {
      changeSeq += 1;
      const payload = JSON.stringify({ seq: changeSeq, at: Date.now(), files: paths.slice(0, 20), count: paths.length });
      log(`[inklab] 源码变化 ${paths.length} 个文件 → 推给 ${clients.size} 个宿主页面`);
      onChange?.(paths);
      for (const res of clients) {
        try { res.write(`event: change\ndata: ${payload}\n\n`); } catch { clients.delete(res); }
      }
    },
  });

  let watcher = null;
  try {
    // recursive 在 macOS/Windows 上原生支持，Linux 要 Node 20+；不支持就退化成不热重载，
    // 但服务本身照跑——热重载没了顶多手动点「重载工程」，不该因此起不来。
    watcher = watch(project.watchPath, { recursive: project.watchRecursive }, (_type, filename) => {
      const rel = project.type === 'aix'
        ? project.describe().name
        : String(filename || '').split(sep).join('/');
      if (!rel) return;
      if (shouldIgnoreWatchPath(rel)) return;
      batcher.push(rel);
    });
  } catch (err) {
    log(`[inklab] fs.watch 起不来，热重载不可用：${err && err.message}`);
  }

  return {
    watching: Boolean(watcher),

    /** 接一个 /api/watch 的 SSE 客户端：先说 hello，之后每批变化推一条 change，断线自动摘除。 */
    connect(req, res) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ input: project.path, sourceType: project.type, watching: Boolean(watcher) })}\n\n`);
      clients.add(res);
      // 心跳：反代/浏览器都会掐掉长时间不出声的连接，注释行不触发 onmessage。
      const beat = setInterval(() => { try { res.write(': keepalive\n\n'); } catch { /* 掉线下面会清 */ } }, 25_000);
      req.on('close', () => { clearInterval(beat); clients.delete(res); });
    },

    close() {
      batcher.stop();
      if (watcher) watcher.close();
      for (const res of clients) { try { res.end(); } catch { /* 掉线的连接不拦关闭 */ } }
      clients.clear();
    },
  };
}
