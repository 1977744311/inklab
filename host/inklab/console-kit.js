// console-kit.js — 能力控制台各面板共用的动作外壳：取能力、统一说人话的报错、动完刷新状态。

import { boot, esc } from '/host/inklab/dom.js';
import { capsOf } from '/host/inklab/state.js';
import { inputTargets } from '/host/inklab/input.js';
import { refreshCapState, refreshInspector } from '/host/inklab/inspector.js';

/** 控制台每个动作都可能抛（比如没开麦就注入转写）——统一在这里说人话，不让异常沉进 console。 */
export function guard(fn, okMsg) {
  return () => {
    const caps = capsOf();
    if (!caps) { boot('引擎还没跑起来', 'warn'); return; }
    try {
      const r = fn(caps);
      if (okMsg) boot(typeof okMsg === 'function' ? okMsg(r) : okMsg, 'ok');
    } catch (err) {
      boot(`能力控制台：${esc(err && err.message)}`, 'err');
    }
    refreshCapState();
  };
}

export function guardStages(fn, okMsg) {
  return () => {
    const stages = inputTargets();
    if (!stages.length) { boot('引擎还没跑起来', 'warn'); return; }
    const results = [];
    const errors = [];
    for (const stage of stages) {
      try { results.push({ lane: stage.id, value: fn(stage.caps, stage) }); }
      catch (error) { errors.push({ lane: stage.id, message: error?.message || String(error) }); }
    }
    if (okMsg && results.length) {
      const message = typeof okMsg === 'function' ? okMsg(results[0].value, results) : okMsg;
      boot(`${message} · ${results.length}/${stages.length} lane`, errors.length ? 'warn' : 'ok');
    }
    for (const error of errors) boot(`能力控制台 [${esc(error.lane)}]：${esc(error.message)}`, 'err');
    refreshCapState();
    refreshInspector();
  };
}
