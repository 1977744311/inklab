// e2e-llm.test.mjs — e2e runner 的 LLM 一侧（lib/node/e2e-llm.mjs）：场景声明怎么与整轮缺省、
// 命令行合并，配置比对与整页导航，record 录像带的落盘目标、归桶、钉模型与落盘。全部不碰浏览器与网络。
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  resolveScenarioLlm, sameLlmConfig, describeLlm, cassetteTargetFor, pinCassetteModel,
  shouldNavigateForScenario, addToCassetteBucket, saveCassettes,
} from '../lib/node/e2e-llm.mjs';
import { CASSETTE_VERSION, hash16, stableStringify } from '../lib/caps/llm.mjs';

test('场景隔离：首场配置相同可复用新页，第二场起同配置也必须整页导航', () => {
  const replay = { mode: 'replay', cassette: 'x.json', model: 'm' };
  assert.equal(shouldNavigateForScenario(0, replay, replay), false);
  assert.equal(shouldNavigateForScenario(0, { ...replay, model: 'other' }, replay), true);
  assert.equal(shouldNavigateForScenario(1, replay, replay), true,
    '只 reload InkView 会残留 Web Bluetooth wrapper，场景间必须换 document');
});

// ── 场景级 LLM 声明（「on 与 off 一条命令一起跑」）─────────────────────────
//
// 这一层要挡住的坏有四种，下面每条测试对着一种：
//   ① 声明被整轮缺省顶掉 → 在线场景在默认跑里悄悄退回 off，测的还是降级路径（正是本波要修的病）；
//   ② 命令行 `--llm live` 顶不动声明 → 真模型抽检跑不起来，得逐个场景改文件；
//   ③ replay 忘了钉 model → 录像键跟着本机 llm.local.json 的模型名走，换台机器恒 replay-miss；
//   ④ record 落盘落到 default.json → 「录一遍 → 提交 → 以后 replay」这条路闭不上环。

test('场景级 LLM：声明赢过整轮缺省（默认跑里在线场景不会被悄悄退回 off）', () => {
  const online = { id: 'llm-fc-intent', llm: { mode: 'replay', cassette: 'e2e/cassettes/fc.json', model: 'inklab-cassette' } };
  const plain = { id: 'voice-nav' };

  // 整轮缺省是 off（工程没有 default.json 时就是这样），声明照样把自己切到 replay。
  assert.deepEqual(resolveScenarioLlm(online, {}, 'off'),
    { mode: 'replay', cassette: 'e2e/cassettes/fc.json', model: 'inklab-cassette', expectOutcomes: null });
  // 没声明的场景吃缺省 —— 既有场景一个都不受影响。
  assert.deepEqual(resolveScenarioLlm(plain, {}, 'off'), { mode: 'off', cassette: null, model: null });
});

test('场景级 LLM：显式声明 off 的场景，即使整轮缺省是 replay 也照样离线', () => {
  // 工程一旦有了 e2e/cassettes/default.json，整轮缺省就变成 replay。
  // offline-degrade 那类场景必须还是离线的——它测的是「模型压根不在场」那一支。
  const offline = { id: 'offline-degrade', llm: { mode: 'off' } };
  assert.deepEqual(resolveScenarioLlm(offline, {}, 'replay'), { mode: 'off', cassette: null, model: null });
});

test('场景级 LLM：命令行 --llm 恒赢（--llm live 一把切成真模型抽检，不必逐个改声明）', () => {
  const online = { id: 'x', llm: { mode: 'replay', cassette: 'e2e/cassettes/fc.json', model: 'inklab-cassette' } };
  const offline = { id: 'y', llm: { mode: 'off' } };

  const live = resolveScenarioLlm(online, { llm: 'live' }, 'off');
  assert.equal(live.mode, 'live');
  assert.equal(live.cassette, null, 'live 不吃录像');
  assert.equal(live.model, null, '假模型名只用于回放对键；live 要打真上游，钉了只会换回 400');

  // 显式 off 也能把在线场景按下去（排查「是不是模型这一路的锅」时的 A/B）。
  assert.equal(resolveScenarioLlm(online, { llm: 'off' }, 'replay').mode, 'off');
  // 反过来，显式 replay 也能把声明 off 的场景拽上线。
  assert.equal(resolveScenarioLlm(offline, { llm: 'replay', cassette: 'e2e/cassettes/z.json' }, 'off').cassette,
    'e2e/cassettes/z.json');
});

test('场景级 LLM：replay 的 model 钉在声明里（录像键含 model，不钉就跨不了机器）', () => {
  const noModel = { id: 'x', llm: { mode: 'replay', cassette: 'e2e/cassettes/a.json' } };
  assert.equal(resolveScenarioLlm(noModel, {}, 'off').model, null,
    '没声明 model 就是 null —— 宿主会回落到 llm.local.json/环境变量里的真模型名');

  const withModel = { id: 'x', llm: { mode: 'replay', cassette: 'e2e/cassettes/a.json', model: 'inklab-cassette' } };
  assert.equal(resolveScenarioLlm(withModel, {}, 'off').model, 'inklab-cassette');
  // record 时**不能**钉假模型名：那一发是真的要打给上游的。
  assert.equal(resolveScenarioLlm(withModel, { llm: 'record' }, 'off').model, null);
});

test('场景级 LLM：--cassette 顶掉声明里的录像（换一盘录像 A/B 不用改场景文件）', () => {
  const s = { id: 'x', llm: { mode: 'replay', cassette: 'e2e/cassettes/a.json', model: 'm' } };
  assert.equal(resolveScenarioLlm(s, { cassette: 'e2e/cassettes/b.json' }, 'off').cassette, 'e2e/cassettes/b.json');
});

test('LLM 配置比对：同一份配置不重复重载，任何一项变了都要重载', () => {
  const a = { mode: 'replay', cassette: 'x.json', model: 'm' };
  assert.equal(sameLlmConfig(a, { ...a }), true);
  assert.equal(sameLlmConfig(a, { ...a, cassette: 'y.json' }), false, '换录像必须重载：录像是装载期读进去的');
  assert.equal(sameLlmConfig(a, { ...a, model: 'other' }), false, '换 model 会换掉所有录像键');
  assert.equal(sameLlmConfig(a, { ...a, mode: 'live' }), false);
  // 缺省形状与显式 off 是同一个（首次装载那份配置就是缺省形状）。
  assert.equal(sameLlmConfig(null, { mode: 'off', cassette: null, model: null }), true);
});

test('LLM 配置人话化：off 就一个字，在线时把录像与钉死的模型都说出来', () => {
  assert.equal(describeLlm({ mode: 'off' }), 'off');
  assert.equal(describeLlm(null), 'off');
  assert.equal(describeLlm({ mode: 'replay', cassette: 'e2e/cassettes/fc.json', model: 'inklab-cassette' }),
    'replay · fc.json · model=inklab-cassette');
  assert.equal(describeLlm({ mode: 'live' }), 'live');
});

test('record 落盘目标：优先落回场景自己声明的录像带（「录一遍 → 提交 → 以后 replay」闭环）', () => {
  const s = { id: 'x', llm: { mode: 'replay', cassette: 'e2e/cassettes/fc.json', model: 'm' } };
  assert.equal(cassetteTargetFor(s, {}), 'e2e/cassettes/fc.json');
  // --save-cassette 显式点名时听它的。
  assert.equal(cassetteTargetFor(s, { saveCassette: 'e2e/cassettes/tmp.json' }), 'e2e/cassettes/tmp.json');
  // 没声明也没点名 → 老口径 default.json。
  assert.equal(cassetteTargetFor({ id: 'y' }, {}), 'e2e/cassettes/default.json');
});

test('场景级 LLM：expectOutcomes 原样透传，且只在 replay 有意义', () => {
  const decld = resolveScenarioLlm({ llm: {
    mode: 'replay', cassette: 'e2e/cassettes/x.json', model: 'm',
    expectOutcomes: ['replay-miss'],
  } }, {}, 'off');
  assert.deepEqual(decld.expectOutcomes, ['replay-miss']);
  assert.equal(resolveScenarioLlm({ llm: { mode: 'off', expectOutcomes: ['replay-miss'] } }, {}, 'off').expectOutcomes ?? null, null);
});

test('场景级 LLM：坏形状不炸（llm 写成字符串/null/缺 mode 都按缺省处理）', () => {
  assert.equal(resolveScenarioLlm({ id: 'x', llm: 'replay' }, {}, 'off').mode, 'off');
  assert.equal(resolveScenarioLlm({ id: 'x', llm: null }, {}, 'off').mode, 'off');
  assert.equal(resolveScenarioLlm({ id: 'x', llm: {} }, {}, 'replay').mode, 'replay');
  assert.equal(resolveScenarioLlm(null, {}, 'off').mode, 'off');
  assert.equal(resolveScenarioLlm(undefined, {}).mode, 'off');
});

test('录完即清洗：键钉到场景声明的假模型名上（不钉的话录像带只在录它那台机器上命中）', () => {
  const raw = {
    version: 1,
    apiStyle: 'openai-chat-completions',
    entries: [{
      key: 'ffffffffffffffff', // 录制时按真模型名算出来的键
      label: '意图分类',
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: 'data: [DONE]\n\n',
      request: { model: 'dashscope/qwen3.7-plus', stream: true, messages: [{ role: 'user', content: '你好' }], tools: [] },
    }],
  };
  const pinned = pinCassetteModel(raw, 'inklab-cassette');
  const entry = pinned.entries[0];

  assert.equal(entry.request.model, 'inklab-cassette', '请求里的模型名要换成钉死的那个');
  assert.notEqual(entry.key, raw.entries[0].key, '换了 model 就必须换键——不换等于没钉');
  // 键 = hash16(stableStringify(归一化请求))，与 llm.mjs 的 cassetteKey 同一口径。
  assert.equal(entry.key, hash16(stableStringify(entry.request)));
  assert.equal(entry.body, raw.entries[0].body, '正文一个字节都不该动');
  assert.equal(entry.headers['content-type'], 'text/event-stream');
});

test('录完即清洗：没声明 model 就原样不动（别悄悄改一份不知道要钉成什么的录像）', () => {
  const raw = { version: 1, entries: [{ key: 'abc', request: { model: 'real-model' } }] };
  assert.deepEqual(pinCassetteModel(raw, null).entries, raw.entries);
  assert.deepEqual(pinCassetteModel(raw, '   ').entries, raw.entries);
});

test('录完即清洗：手写录像带（没有 request 元数据）原样留着，不写坏它', () => {
  const handWritten = { version: 1, entries: [{ key: '256edcf5c80e2a91', body: 'data: [DONE]\n\n' }] };
  const out = pinCassetteModel(handWritten, 'inklab-cassette');
  assert.deepEqual(out.entries[0], handWritten.entries[0], '重算不了键就别动——静默改键会让整盘录像失效');
  assert.deepEqual(pinCassetteModel({}, 'm').entries, []);
});

// ── record 录像带：归桶与落盘 ───────────────────────────────────────────
//
// 「录一遍 → 提交 → 以后 replay」的最后一段。这里错了不会当场报错，而是录像带里少条目、
// 带着本机真模型名的键、或版本号和 llm.mjs 对不上——到别的机器 replay 时才一片未命中。

const recorded = (content, body) => ({
  key: `raw-${content}`, status: 200, body,
  request: { model: 'real-model', stream: true, messages: [{ role: 'user', content }], tools: [] },
});
const recordMeta = (id, cassette, model) => ({ id, llm: { mode: 'record', cassette, ...(model ? { model } : {}) } });

test('record 归桶：同一目标的多个场景并进一盘、同请求后录的覆盖先录的，不同目标各成一桶', () => {
  const buckets = new Map();
  const shared = 'e2e/cassettes/shared.json';
  addToCassetteBucket(buckets, {
    id: 'a', meta: recordMeta('a', shared, 'inklab-cassette'), opts: {},
    cassette: { apiStyle: 'openai-chat-completions', entries: [recorded('甲', 'old'), recorded('乙', 'keep')] },
  });
  addToCassetteBucket(buckets, {
    id: 'b', meta: recordMeta('b', shared, 'inklab-cassette'), opts: {},
    cassette: { entries: [recorded('甲', 'new'), { body: '没有 key 的条目不收' }] },
  });
  addToCassetteBucket(buckets, {
    id: 'c', meta: recordMeta('c', 'e2e/cassettes/own.json'), opts: {},
    cassette: { apiStyle: 'openai-chat-completions', entries: [recorded('丙', 'x')] },
  });

  addToCassetteBucket(buckets, {
    id: 'd', meta: recordMeta('d', 'e2e/cassettes/own.json'), opts: { saveCassette: 'e2e/cassettes/forced.json' },
    cassette: { apiStyle: 'openai-chat-completions', entries: [recorded('丁', 'y')] },
  });

  assert.deepEqual([...buckets.keys()], [shared, 'e2e/cassettes/own.json', 'e2e/cassettes/forced.json'],
    '--save-cassette 把目标顶到命令行给的那盘');
  const bucket = buckets.get(shared);
  assert.deepEqual(bucket.from, ['a', 'b']);
  assert.equal(bucket.pin, 'inklab-cassette');
  assert.equal(bucket.apiStyle, 'openai-chat-completions', 'apiStyle 取第一次归桶时的');
  const bodies = [...bucket.entries.values()].map((e) => e.body).sort();
  assert.deepEqual(bodies, ['keep', 'new'], '同请求（同钉后的键）后录的盖掉先录的；没有 key 的不进桶');
  for (const [key, entry] of bucket.entries) {
    assert.equal(entry.request.model, 'inklab-cassette');
    assert.equal(key, hash16(stableStringify(entry.request)), '桶里的键是钉模型后重算的');
  }

  const own = buckets.get('e2e/cassettes/own.json');
  assert.equal(own.pin, null, '场景没声明 llm.model 就不钉');
  assert.deepEqual([...own.entries.keys()], ['raw-丙'], '不钉就保留录制时的键');
});

test('record 落盘：写到 <工程>/<目标>，带 llm.mjs 的版本号与来源说明；空桶不落；发布包不能写', async () => {
  const appDir = await mkdtemp(join(tmpdir(), 'inklab-cassettes-'));
  const log = mock.method(console, 'log', () => {});
  try {
    const bucket = (entries, extra) => ({ apiStyle: 'openai-chat-completions', entries: new Map(entries), pin: null, from: [], ...extra });
    const buckets = new Map([
      ['e2e/cassettes/pinned.json', bucket([['k1', { key: 'k1', body: 'x' }]], { pin: 'inklab-cassette', from: ['a', 'b'] })],
      ['e2e/cassettes/unpinned.json', bucket([['k2', { key: 'k2' }]], { apiStyle: undefined, from: ['c'] })],
      ['e2e/cassettes/empty.json', bucket([], { from: ['d'] })],
    ]);

    const saved = await saveCassettes(buckets, appDir);
    assert.deepEqual(saved, ['e2e/cassettes/pinned.json', 'e2e/cassettes/unpinned.json']);
    assert.deepEqual((await readdir(join(appDir, 'e2e/cassettes'))).sort(), ['pinned.json', 'unpinned.json']);

    const pinned = JSON.parse(await readFile(join(appDir, 'e2e/cassettes/pinned.json'), 'utf8'));
    assert.equal(pinned.version, CASSETTE_VERSION, '版本号跟着 llm.mjs 走，不另写一份');
    assert.equal(pinned.apiStyle, 'openai-chat-completions');
    assert.deepEqual(pinned.entries, [{ key: 'k1', body: 'x' }]);
    assert.match(pinned._读我, /来源场景：a、b/);
    assert.match(pinned._读我, /键已钉到假模型名 `inklab-cassette`/);
    assert.match(pinned._读我, /不含任何请求头，因此不含密钥/, '录像带自述里的「不含密钥」承诺不能悄悄丢');

    const unpinned = JSON.parse(await readFile(join(appDir, 'e2e/cassettes/unpinned.json'), 'utf8'));
    assert.equal(unpinned.apiStyle, 'openai-chat-completions', '桶里没记 apiStyle 就落缺省口径');
    assert.match(unpinned._读我, /场景没声明 llm\.model/);

    await assert.rejects(saveCassettes(buckets, null), /发布包跑测不能写 LLM 录像：e2e\/cassettes\/pinned\.json/);
  } finally {
    log.mock.restore();
    await rm(appDir, { recursive: true, force: true });
  }
});
