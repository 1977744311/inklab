// 兼容面的金标准值：LLM 录像带的键、截图基线的源码指纹。
//
// 用户手里已经存着按这两套算法生成的东西——e2e/cassettes 里的键、基线记录里的 sourceStamp。
// caps-llm.test.mjs 与 stamp.test.mjs 验证的是「相同输入得相同输出、不同输入得不同输出」，
// 算法整个换掉它们照样全绿；这里把具体输出钉死，任何一条变红都意味着你正在让用户已有的
// 录像带 / 基线整体失效（replay-miss、满屏 stale）。
//
// 确需改动：在 CHANGELOG 里写明哪些录像会未命中（要重录或登记 aliases）、哪些基线要重新 --accept，
// 录像键同时评估是否升 CASSETTE_VERSION，并在同一个提交里更新这里的值。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CASSETTE_VERSION, cassetteKey, hash16, normalizeRequestBody, stableStringify,
} from '../lib/caps/llm.mjs';
import { bundleHash, createSourceStamp, hashFile } from '../lib/stamp.mjs';

// ── 录像带键 ────────────────────────────────────────────────────────────

const chat = (messages, extra = {}) => JSON.stringify({ model: 'm', stream: false, messages, ...extra });

// 每个易变片段的种类（时间戳、日期、中文日期、时刻、uuid、长数字、长十六进制）都在 volatile 里出现一次。
const CASSETTE_KEYS = [
  ['最小请求', chat([{ role: 'user', content: 'hi' }]), '3e9c7ac606922759'],
  ['stream 进键', chat([{ role: 'user', content: 'hi' }], { stream: true }), 'ccc387cfb96dc28a'],
  ['易变片段全家福', JSON.stringify({
    model: 'qwen-plus', stream: true,
    messages: [
      { role: 'system', content: '现在是 2026-08-25T10:00:00Z，今天 2026年8月25日，上次 2026-08-24。' },
      { role: 'user', content: '本组 18:42 结束，会话 3f2a1b4c-5d6e-7f80-9a1b-2c3d4e5f6071，请求 1756108800123，trace a1b2c3d4e5f60718，开始训练' },
    ],
  }), 'fd0b0bfbacba687c'],
  ['易变片段的边界：10 位数字、16 位十六进制算，9 位、15 位不算',
    chat([{ role: 'user', content: '秒级 1756108800 与 123456789、0123456789abcde 不算易变，0123456789abcdef 才算' }]), 'e9d328ff2a76d7d1'],
  ['多模态图片只按长度进键', JSON.stringify({
    model: 'vl', stream: false,
    messages: [{ role: 'user', content: [
      { type: 'text', text: '这是什么器械' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ] }],
  }), '7a99762d0021c350'],
  ['工具按名字排序、parameters 稳定序列化', JSON.stringify({
    model: 'm', stream: true, messages: [{ role: 'user', content: '结束训练' }],
    tools: [
      { type: 'function', function: { name: 'run_feature', parameters: { type: 'object', required: ['feature'], properties: { feature: { type: 'string', enum: ['finish_workout'] } } } } },
      { type: 'function', function: { name: 'cancel', parameters: { type: 'object' } } },
    ],
  }), 'cb5cb61ff1bee9f2'],
  ['parameters 已是字符串（录像里存的 canonical）', chat([], { tools: [{ function: { name: 'a', parameters: '{"type":"object"}' } }] }), '97af3b045ac6cf1d'],
  ['不是 JSON：整段文本去易变片段', '开始 2026-08-25 10:00 训练 plain text', 'c30f684c834fd747'],
  ['JSON 但不是对象', '[1,2,3]', 'b731413f312e7537'],
  ['缺 model 与 stream 字段按空串、false 进键', JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }), '68cc1211abd78a6c'],
  ['空对象', '{}', 'ba09e5e860159e4c'],
];

for (const [name, body, key] of CASSETTE_KEYS) {
  test(`录像键金标准：${name}`, () => {
    assert.equal(cassetteKey(body), key);
  });
}

test('录像键的组成件：哈希、稳定序列化、归一化后的形状、带版本号', () => {
  assert.equal(hash16(''), '811c9dc501000193');
  assert.equal(hash16('abc'), '1a47e90b5d4dbc66');
  assert.equal(hash16('中文'), '5132b5add7272976');
  assert.equal(hash16('f8'), '0d2262734251f44a', '两个 32 位通道各自不足 8 位都要补 0（前一半）');
  assert.equal(hash16('al'), '3f24efc007333959', '两个 32 位通道各自不足 8 位都要补 0（后一半）');
  assert.equal(stableStringify({ b: 1, a: [2, { d: undefined, c: 'x' }], n: null }), '{"a":[2,{"c":"x","d":null}],"b":1,"n":null}');
  assert.deepEqual(normalizeRequestBody(chat([{ role: 'user', content: '于 2026-08-25 开练' }])).canonical, {
    model: 'm', stream: false, messages: [{ role: 'user', content: '于 <DATE> 开练' }], tools: [],
  });
  assert.equal(CASSETTE_VERSION, 1);
});

// ── 基线指纹 ────────────────────────────────────────────────────────────

const FILES = { 'app.json': '{"pages":["p"]}', 'app.js': 'export default {}' };

test('基线指纹金标准：文件哈希（FNV-1a 64，文本与字节同口径）与 bundle 哈希', () => {
  assert.equal(hashFile(''), 'cbf29ce484222325');
  assert.equal(hashFile('abc'), 'e71fa2190541574b');
  assert.equal(hashFile('aa'), '089c4307b54596b7', '十六进制不足 16 位要在前面补 0');
  assert.equal(hashFile('中文'), '514dcc99d8cadec5', '文本按 UTF-8 字节算');
  assert.equal(hashFile(new TextEncoder().encode('abc')), 'e71fa2190541574b');
  assert.equal(bundleHash(FILES), 'a7050b2e735212c6');
});

test('基线指纹金标准：各分量与展示用的 12 位', () => {
  assert.deepEqual(createSourceStamp({
    files: FILES,
    engine: { build: '0.17.0-daily.202608180107', wasmSha256: 'a08b26b9514ad082f36941b4d1fd057e' },
    viewport: { width: 480, height: 352, scaleFactor: 2 },
    scenario: 'onboarding', fixtures: 'asr-a',
  }), {
    stamp: 'a5e8882f579c',
    full: 'a5e8882f579cbc16',
    parts: {
      bundleHash: 'a7050b2e735212c6',
      engineBuild: '0.17.0-daily.202608180107',
      wasmSha256: 'a08b26b9514ad082',
      viewport: '480x352@2',
      scenario: 'onboarding',
      fixtures: 'asr-a',
    },
  });
});

test('基线指纹金标准：引擎同时给 build 与 version 时取 build', () => {
  assert.deepEqual(createSourceStamp({
    files: FILES,
    engine: { build: '0.17.0-daily.202608180107', version: '0.17.0', wasmSha256: 'a08b26b9514ad082f36941b4d1fd057e' },
    viewport: { width: 480, height: 352, scaleFactor: 2 },
  }), {
    stamp: '4c03d20f2f73',
    full: '4c03d20f2f7357af',
    parts: {
      bundleHash: 'a7050b2e735212c6',
      engineBuild: '0.17.0-daily.202608180107',
      wasmSha256: 'a08b26b9514ad082',
      viewport: '480x352@2',
      scenario: '',
      fixtures: '',
    },
  });
});

test('基线指纹金标准：文件名、场景、夹具含中文（文本一律按 UTF-8 字节进指纹）', () => {
  const files = { 'app.json': '{"title":"新手引导"}', 'pages/主页.js': 'export default {}' };
  assert.equal(bundleHash(files), 'f6bbb904e6cbdd5c');
  assert.deepEqual(createSourceStamp({
    files, engine: { version: '0.16.1' }, viewport: { width: 480, height: 352 }, scenario: '新手引导', fixtures: '转写-甲',
  }), {
    stamp: 'a157a55f483e',
    full: 'a157a55f483e43bd',
    parts: {
      bundleHash: 'f6bbb904e6cbdd5c',
      engineBuild: '0.16.1',
      wasmSha256: '',
      viewport: '480x352@1',
      scenario: '新手引导',
      fixtures: '转写-甲',
    },
  });
});

test('基线指纹金标准：只给 version、没有 wasm 摘要与 DPR 时的缺省', () => {
  assert.deepEqual(createSourceStamp({ files: FILES, engine: { version: '0.16.1' }, viewport: { width: 480, height: 352 } }), {
    stamp: 'd3e81ca5d36c',
    full: 'd3e81ca5d36c36d4',
    parts: {
      bundleHash: 'a7050b2e735212c6',
      engineBuild: '0.16.1',
      wasmSha256: '',
      viewport: '480x352@1',
      scenario: '',
      fixtures: '',
    },
  });
});
