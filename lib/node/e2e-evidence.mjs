// e2e-evidence.mjs — e2e runner 收尾取证这一段：网络账面摘要、单个场景的结论、截图与录屏落盘。
// 从页面取回的东西一律经 CDP 分片（e2e-browser.mjs 的 readChunkedString / evalInPage）：
// 单条响应远离 WebSocket 的 4MiB 上限，单张取图失败只记一笔、不拖累整份报告。runner 的编排在 e2e.mjs。

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { summarize } from '../shots.mjs';
import { evalInPage, readChunkedString } from './e2e-browser.mjs';

/**
 * 本轮的**网络账面摘要**。
 *
 * 为什么进报告：「全程零真实外呼」是隐私与稳定性的核心结论，但它此前只活在场景内的一条断言里
 * ——跑完就没了，事后翻 last-run.json 看不出「这一轮到底有没有东西打出去、被挡下的是谁」。
 * 这里把 fetch 层的账按域名收敛成两张名单存进报告：`externalStubs` 是被外域闸挡下的（好事，
 * 但要看得见挡的是谁），`passed` 是真的放行出去的（**非本机域名出现在这里就是要查的事**）。
 *
 * 一处要一起读的口径：`passed` 记的是**外域闸**放行了什么，闸内侧还有一层 LLM 拦截。
 * 所以 `--llm replay` 时 LLM 端点（缺省是 `replay.inklab.invalid`，RFC 2606 永不解析）会出现在
 * `passed` 里——那次「放行」只是穿过闸，随后由录像层就地作答，并没有出网。判「有没有真出去」时
 * 请连同同一份报告里的 `llm.mode` 与 `llm.exchanges`（replay-hit / replay-miss）一起看。
 *
 * @param {Array<object>} requests `caps.net.requests` 的快照
 * @param {{truncatedLog?:boolean}} [stats] `caps.net.logStats()`；账被丢过就必须标出来，
 *   否则「passed 是空的」可能只是因为记录被体积闸丢了（假阴性）。
 */
export function summarizeNetLog(requests, stats = {}) {
  const rows = Array.isArray(requests) ? requests.filter((r) => r && r.layer === 'fetch') : [];
  const originOf = (url) => {
    try { return new URL(String(url)).origin; } catch { return String(url || '').slice(0, 80) || '(空)'; }
  };
  const tally = (pred) => {
    const counts = new Map();
    for (const r of rows) {
      if (!pred(r)) continue;
      const key = originOf(r.url);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1))
      .map(([origin, count]) => ({ origin, count }));
  };
  const externalStubs = tally((r) => r.decision === 'external-stub');
  const passed = tally((r) => r.decision === 'pass');
  return {
    ...(requests?.some(r => r.layer === 'ws') ? { websocket: requests.filter(r => r.layer === 'ws') } : {}),
    fetchCalls: rows.length,
    externalStubs,
    passed,
    blocked: rows.filter((r) => r.decision === 'block').length,
    stubbed: rows.filter((r) => r.decision === 'status').length,
    truncatedLog: Boolean(stats && stats.truncatedLog),
  };
}

/**
 * 单个场景的结论。步骤失败恒 fail；截图基线只在「工程已有基线」时强制
 * （逼没建过基线的工程先 --accept 一次不合理），--accept 本轮只收图不判图。
 */
export function judgeScenario({
  report, shotReport, accepted, llmMode = 'off', llmExchanges = [], llmExpect = null, evidenceProblems = [],
}) {
  const problems = [];
  if (!report.ok) problems.push(`步骤失败：${report.summary}`);
  // 取证环节（截图报告、截图落盘）出的岔子：步骤全绿也不能判过——证据没拿全。
  for (const p of Array.isArray(evidenceProblems) ? evidenceProblems : []) if (p) problems.push(String(p));
  if (llmMode === 'replay') {
    const misses = (Array.isArray(llmExchanges) ? llmExchanges : [])
      .filter((entry) => entry && entry.outcome !== 'replay-hit')
      .map((entry) => entry.outcome || '未知结果');
    if (Array.isArray(llmExpect)) {
      // 场景声明了设计内非命中：按精确多重集对账。多了、少了、种类不对都红——
      // 这比「有 miss 就红」更严：预期的 fault 没发生同样是回归。
      const actual = [...misses].sort();
      const expected = [...llmExpect].sort();
      const same = actual.length === expected.length && actual.every((v, i) => v === expected[i]);
      if (!same) {
        problems.push(`LLM 回放结果与场景声明不符（声明 [${expected.join('、') || '无'}]，实际 [${actual.join('、') || '无'}]）`);
      }
    } else if (misses.length) {
      problems.push(`LLM 回放未命中 ${misses.length} 次（${misses.join('、')}）`);
    }
  }
  if (!accepted && shotReport && shotReport.hasBaselines) {
    const s = summarize(shotReport.baseline);
    if (!s.ok) {
      const why = [];
      if (s.changed) why.push(`变了 ${s.changed}`);
      if (s.new) why.push(`新增 ${s.new}（有基线的工程冒出没基线的屏，先 --accept 收编）`);
      if (s.missing) why.push(`未采 ${s.missing}`);
      if (s.stale) why.push(`陈旧 ${s.stale}`);
      problems.push(`截图基线不通过：${why.join(' · ')}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

// ── 逐场景落盘与归档 ────────────────────────────────────────────────────

/**
 * 截图落盘：报告目录恒写（排障要看图）；--accept 时另写基线 + 元数据。
 * PNG 由 `fetchDataUrl(name)` 逐张取（runner 里经 CDP 分片读，见 fetchShotDataUrl），
 * 单张失败只记一笔、不拖累其余几张。返回 `{ files, problems }`，files 是报告里引用的相对路径。
 */
export async function saveShots({ shots, stamp, fetchDataUrl, id, reportDir, reportRel, appDir, accept }) {
  const files = [];
  const problems = [];
  const outDir = join(reportDir, id);
  for (const s of shots) {
    let png;
    try {
      const dataUrl = await fetchDataUrl(s.name);
      const prefix = 'data:image/png;base64,';
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix)) throw new Error('不是 PNG dataUrl');
      png = Buffer.from(dataUrl.slice(prefix.length), 'base64');
    } catch (err) {
      problems.push(`截图「${s.name}」没取回来：${err && err.message}`);
      continue;
    }
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, `${s.name}.png`), png);
    files.push(`${reportRel === '.' ? '' : `${reportRel}/`}${id}/${s.name}.png`);
    if (accept && stamp) {
      const baseDir = join(appDir, 'e2e', 'baselines', id);
      await mkdir(baseDir, { recursive: true });
      await writeFile(join(baseDir, `${s.name}.png`), png);
      await writeFile(join(baseDir, `${s.name}.json`), JSON.stringify({
        name: s.name, scenario: id, capturedAt: new Date().toISOString(),
        sourceStamp: stamp, width: s.width, height: s.height,
      }, null, 2));
    }
  }
  return { files, problems };
}

/** 经 CDP 分片取上一场某张截图的 dataUrl（单条响应 ≤1MiB，远离 WebSocket 的 4MiB 上限）。 */
export function fetchShotDataUrl(cdp, sessionId, id, name) {
  return readChunkedString((start, end) => evalInPage(cdp, sessionId,
    `__inklab.e2eShotSlice(${JSON.stringify(id)}, ${JSON.stringify(name)}, ${start}, ${end})`,
    { timeoutMs: 30_000 }));
}

/**
 * 舞台录屏落盘：宿主在 runScenario 里已封口（download:false），这里把 Blob 按 256KiB
 * 分片经 CDP 拉回来写进报告目录（与截图同目录、随报告可再生、不入库），
 * 再把页面里的成片对象弹掉，免得长整轮把几百 MB 的 Blob 都攒在内存里。返回报告里引用的相对路径。
 */
export async function pullRecording({ cdp, sessionId, report, id, reportDir, reportRel, canRecordVideo }) {
  let videoFile = null;
  if (canRecordVideo && report.recording) {
    try {
      const info = await evalInPage(cdp, sessionId,
        '(() => { const r = (__inklab.recordings || []).at(-1);'
        + ' return r && r.blob ? { size: r.blob.size, extension: r.extension, pptReady: r.pptReady,'
        + ' durationMs: r.durationMs } : null; })()');
      if (info && info.size > 0) {
        // Keep CDP responses bounded; long recordings must not saturate the command channel.
        const CHUNK = 256 * 1024;
        const parts = [];
        for (let offset = 0; offset < info.size; offset += CHUNK) {
          const end = Math.min(offset + CHUNK, info.size);
          const b64 = await evalInPage(cdp, sessionId,
            `__inklab.recordings.at(-1).blob.slice(${offset}, ${end}).arrayBuffer()`
            + '.then((buf) => { const u = new Uint8Array(buf); let s = "";'
            + ' for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));'
            + ' return btoa(s); })', { timeoutMs: 60_000 });
          parts.push(Buffer.from(b64, 'base64'));
        }
        const outDir = join(reportDir, id);
        await mkdir(outDir, { recursive: true });
        await writeFile(join(outDir, `${id}.${info.extension}`), Buffer.concat(parts));
        videoFile = `${reportRel === '.' ? '' : `${reportRel}/`}${id}/${id}.${info.extension}`;
        console.log(`[e2e]   录屏 → ${videoFile}`
          + `（${Math.ceil(info.durationMs / 1000)}s · ${String(info.extension).toUpperCase()}`
          + `${info.pptReady ? ' · 可直接插 PPT' : ' · 插 PPT 前需转 MP4'}）`);
      }
    } catch (err) {
      console.log(`[e2e]   ⚠ 录屏导出失败：${err && err.message}`);
    }
    await evalInPage(cdp, sessionId,
      '(() => { const r = (__inklab.recordings || []).pop();'
      + ' if (r && r.objectUrl) { try { URL.revokeObjectURL(r.objectUrl); } catch {} } return true; })()')
      .catch(() => {});
  }
  return videoFile;
}
