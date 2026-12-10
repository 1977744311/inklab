// e2e-llm.mjs — e2e runner 的 LLM 一侧：场景声明的 LLM 模式怎么变成这一场实际用的配置、
// record 模式录到的条目归到哪份录像带、录像键怎么钉到固定的模型名、录像带怎么落盘。
// 除 saveCassettes 写盘外都是纯逻辑（可单测）。runner 的编排在 e2e.mjs，命令行取值域在 caps/llm.mjs。

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CASSETTE_VERSION, hash16, stableStringify } from '../caps/llm.mjs';

/**
 * **场景级 LLM 声明**（把「在线路径」变成默认闸的一等公民）。
 *
 * 病灶：LLM 模式此前是**整轮一个**（命令行 `--llm` 或 URL 参数），于是默认全量跑只能二选一——
 * 要么全 off（跑到的几乎全是降级路径，在线那一半零覆盖），要么全 replay（离线降级场景反而测不了）。
 * 「off 只是一个 case」这条裁决要求同一条命令里两边都跑到。
 *
 * 做法：场景模块可以自己声明要什么模式：
 *
 *   export default {
 *     id: 'llm-fc-intent',
 *     llm: { mode:'replay', cassette:'e2e/cassettes/llm-fc-intent.json', model:'inklab-cassette' },
 *     build(ctx) { … },
 *   };
 *
 * runner 把声明编码进宿主 URL，并在场景之间整页导航。只重建 InkView 不足以清掉
 * glue/wasm 跨实例缓存的 Web Bluetooth wrapper，因此场景隔离必须是新 document。
 *
 * 优先级（**命令行显式给的 `--llm` 恒赢**）：这样 `--llm live` 才能一把把全轮切成真模型抽检、
 * `--llm record` 才能重录，而不必逐个场景改声明。
 *
 * @param {{id?:string, llm?:{mode?:string, cassette?:string, model?:string}}} scenario 场景元数据
 * @param {{llm?:string|null, cassette?:string|null}} opts 命令行参数
 * @param {string} fallbackMode 既没声明也没显式给时的兜底（main 里算好的整轮缺省模式）
 * @returns {{mode:string, cassette:(string|null), model:(string|null)}}
 */
export function resolveScenarioLlm(scenario, opts = {}, fallbackMode = 'off') {
  const decl = scenario && scenario.llm && typeof scenario.llm === 'object' ? scenario.llm : null;
  const forced = opts.llm ? String(opts.llm) : null;
  const mode = forced || (decl && decl.mode ? String(decl.mode) : '') || String(fallbackMode || 'off');
  if (mode === 'off') return { mode: 'off', cassette: null, model: null };
  const tape = (opts.cassette ? String(opts.cassette) : '')
    || (decl && decl.cassette ? String(decl.cassette) : '');
  return {
    mode,
    cassette: mode === 'replay' ? (tape || null) : null,
    // model 只在**回放**时钉：录像键含 model 字段，录像在哪个名下录的、回放就得钉回哪个
    // （见 llm.mjs normalizeRequestBody）。录制时要打给真上游，钉个假名字只会换回 400。
    model: mode === 'replay' && decl && decl.model ? String(decl.model) : null,
    // 设计内的非命中声明（只在 replay 有意义）：场景明说自己**预期**哪些非 hit 结果
    // （如 fault 演练、故意的 classify miss）。结论闸按精确多重集对账，声明不符照样红。
    expectOutcomes: mode === 'replay' && decl && Array.isArray(decl.expectOutcomes)
      ? decl.expectOutcomes.map((x) => String(x))
      : null,
  };
}

/** 两份 LLM 配置是不是同一个（相同就不必为了切模式白重载一次）。 */
export function sameLlmConfig(a, b) {
  const norm = (x) => ({
    mode: (x && x.mode) || 'off',
    cassette: (x && x.cassette) || null,
    model: (x && x.model) || null,
  });
  const x = norm(a);
  const y = norm(b);
  return x.mode === y.mode && x.cassette === y.cassette && x.model === y.model;
}

/** 首场配置相同可复用刚打开的新页面；从第二场起即使配置相同也必须换 document。 */
export function shouldNavigateForScenario(index, desired, current) {
  return Number(index) > 0 || !sameLlmConfig(desired, current);
}

/** 人话化一份 LLM 配置（日志/报告用）。 */
export function describeLlm(cfg) {
  const mode = (cfg && cfg.mode) || 'off';
  if (mode === 'off') return 'off';
  const bits = [mode];
  if (cfg && cfg.cassette) bits.push(cfg.cassette.replace(/^e2e\/cassettes\//, ''));
  if (cfg && cfg.model) bits.push(`model=${cfg.model}`);
  return bits.join(' · ');
}

/**
 * record 模式下这个场景录到的东西该落到哪个文件。
 * 场景自带声明时就落回它自己的录像带——「录一遍 → 提交 → 以后 replay」这条路才闭得上环。
 */
export function cassetteTargetFor(scenario, opts = {}) {
  const decl = scenario && scenario.llm && typeof scenario.llm === 'object' ? scenario.llm : null;
  return (opts.saveCassette ? String(opts.saveCassette) : '')
    || (decl && decl.cassette ? String(decl.cassette) : '')
    || 'e2e/cassettes/default.json';
}

/**
 * 把录像带的键**钉到一个固定的模型名上**（录完即清洗，`--llm record` 落盘前自动跑）。
 *
 * 修的是什么：录像键含 `model` 字段（llm.mjs `normalizeRequestBody` 保留它，因为换个模型
 * 换的是整个应答）。而录制时用的是本机 `llm.local.json` / `INKLAB_LLM_*` 里的**真模型名**——
 * 于是原样提交的录像带只在录它那台机器上命中，换台机器（或本机换了模型）全线 `replay-miss`。
 * 这个坑第一次出现在 `photo-hit.json`，当时的办法是跑测命令前面挂一句
 * `INKLAB_LLM_MODEL=inklab-cassette`——能用，但每条跑测命令都得记得带上它，忘了就是一片未命中。
 *
 * 现在的办法：场景在 `llm.model` 里声明要钉哪个名字，录制落盘前就地把 `request.model` 换成它
 * 并**重算键**（键 = `hash16(stableStringify(归一化请求))`，重算等价于「用那个模型名录的」）。
 * 回放时宿主按同一个声明把 model 钉回去，键自然对上。钉一个**不存在的**假模型名是刻意的：
 * replay 一个字节都不出网，model 只进哈希、不进任何真实请求。
 *
 * @param {{version?:number, apiStyle?:string, entries?:Array}} cassette exportCassette() 的产物
 * @param {string|null} model 要钉的模型名；空 → 原样返回（没声明就别乱改）
 */
export function pinCassetteModel(cassette, model) {
  const entries = cassette && Array.isArray(cassette.entries) ? cassette.entries : [];
  const name = String(model || '').trim();
  if (!name) return { ...cassette, entries };
  return {
    ...cassette,
    entries: entries.map((e) => {
      // 没有归一化请求（手写录像带可以省掉 request）就重算不了键——原样留着，别悄悄写坏。
      if (!e || !e.request || typeof e.request !== 'object') return e;
      const request = { ...e.request, model: name };
      return { ...e, key: hash16(stableStringify(request)), request };
    }),
  };
}

/**
 * record 模式：把这一场录到的 LLM 条目并进它的目标录像带（桶）。
 * 要在下一次重载前取——能力层一重建，这一场录到的条目就没了。
 */
export function addToCassetteBucket(cassetteBuckets, { id, meta, opts, cassette }) {
  const target = cassetteTargetFor(meta, opts);
  const bucket = cassetteBuckets.get(target)
    || { apiStyle: cassette.apiStyle, entries: new Map(), pin: null, from: [] };
  // 录完即清洗：把键钉到场景声明的假模型名上（否则录像带只在录它那台机器上命中）。
  const pin = (meta.llm && meta.llm.model) || null;
  const cleaned = pinCassetteModel(cassette, pin);
  for (const entry of cleaned.entries || []) {
    if (entry && typeof entry.key === 'string') bucket.entries.set(entry.key, entry);
  }
  if (pin) bucket.pin = pin;
  bucket.from.push(id);
  cassetteBuckets.set(target, bucket);
}

/** record 模式：把录到的 LLM 录像落盘（录像不含请求头，密钥不会跟着走——llm.mjs 保证）。返回写出的相对路径。 */
export async function saveCassettes(cassetteBuckets, appDir) {
  const cassettesSaved = [];
  for (const [rel, bucket] of cassetteBuckets) {
    const entries = [...bucket.entries.values()];
    if (!entries.length) continue;
    if (!appDir) throw new Error(`发布包跑测不能写 LLM 录像：${rel}`);
    const abs = join(appDir, rel);
    await mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, JSON.stringify({
      version: CASSETTE_VERSION,
      apiStyle: bucket.apiStyle || 'openai-chat-completions',
      _读我: `InkLab \`--llm record\` 录于 ${new Date().toISOString().slice(0, 10)}，来源场景：${bucket.from.join('、')}。`
        + (bucket.pin
          ? `键已钉到假模型名 \`${bucket.pin}\`（场景 llm.model 声明的值）——录像键含 model 字段，`
            + '不钉就只在录它那台机器上命中。回放时宿主按同一条声明把 model 钉回去。'
          : '⚠ 场景没声明 llm.model，键里带的是本机真模型名，换台机器会全线 replay-miss。')
        + '录像里不含任何请求头，因此不含密钥（llm.mjs exportCassette 保证）。',
      entries,
    }, null, 2));
    cassettesSaved.push(rel);
    console.log(`[e2e] LLM 录像 ${entries.length} 条 → ${rel}`
      + `${bucket.pin ? `（键已钉到 model=${bucket.pin}）` : '（⚠ 没钉 model，换机器会未命中）'}`);
  }
  return cassettesSaved;
}
