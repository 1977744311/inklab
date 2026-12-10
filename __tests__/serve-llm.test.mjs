// LLM 配置与转发：纯函数（环境变量口、配置合并、requestDefaults 补全、Origin 白名单）逐条钉住；
// 接在一起之后的样子起真服务钉住——环境变量 > llm.local.json（密钥可来自仓库外的密钥文件）、
// 页面拿到的 manifest.llm、/llm/chat/completions 对上游的请求体补全与流式回传。
// 入口校验（Host、Origin、跨站）在 serve-security.test.mjs。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allowedLlmOrigin, fillRequestDefaults, llmEnvConfig, mergeLlmConfig } from '../lib/node/serve-llm.mjs';
import { createServeSandbox } from './support/serve-sandbox.mjs';

test('LLM 环境配置：只透传 INKLAB_LLM_* 变量，空串等同没设', () => {
  assert.deepEqual(llmEnvConfig({}), { endpoint: null, model: null, apiKey: null, apiKeyFile: null });
  assert.deepEqual(llmEnvConfig({
    INKLAB_LLM_ENDPOINT: ' https://x.example/v1/chat/completions ',
    INKLAB_LLM_MODEL: 'gpt-x',
    INKLAB_LLM_API_KEY: '',
    INKLAB_LLM_API_KEY_FILE: '/keys/k',
    OTHER: 'leak-me-not',
  }), { endpoint: 'https://x.example/v1/chat/completions', model: 'gpt-x', apiKey: null, apiKeyFile: '/keys/k' });
});

test('LLM 配置合并：环境变量压过本地档，requestDefaults 只来自本地档', () => {
  const merged = mergeLlmConfig(
    { endpoint: null, model: 'env-model', apiKey: null, apiKeyFile: null },
    {
      endpoint: 'http://127.0.0.1:8317/v1/chat/completions', model: 'file-model',
      apiKeyFile: '/outside/key', requestDefaults: { enable_thinking: false },
    },
  );
  assert.deepEqual(merged, {
    endpoint: 'http://127.0.0.1:8317/v1/chat/completions',
    model: 'env-model',           // 环境变量优先
    apiKey: null,                 // 密钥本体谁都没给——由 serve 按 apiKeyFile 现读
    apiKeyFile: '/outside/key',
    requestDefaults: { enable_thinking: false },
  });
  assert.deepEqual(mergeLlmConfig({}, {}), {
    endpoint: null, model: null, apiKey: null, apiKeyFile: null, requestDefaults: null,
  });
  assert.equal(mergeLlmConfig({}, { requestDefaults: {} }).requestDefaults, null, '空对象等同没配');
});

test('requestDefaults 只补缺失字段：引擎显式写的字段绝不覆盖，非 JSON 原样放行', () => {
  const body = JSON.stringify({ model: 'm', stream: true, messages: [] });
  const out = JSON.parse(fillRequestDefaults(body, { enable_thinking: false, stream: false }));
  assert.equal(out.enable_thinking, false, '缺失字段补上');
  assert.equal(out.stream, true, '引擎写了 stream:true，绝不被 defaults 覆盖');
  assert.equal(fillRequestDefaults('not-json', { a: 1 }), 'not-json', '解不出 JSON 原样转发');
  assert.equal(fillRequestDefaults(body, null), body, '没配 defaults 一字不动');
});

test('allowedLlmOrigin：同端口的 127.0.0.1 / localhost 才算宿主页面自己', () => {
  assert.equal(allowedLlmOrigin('http://127.0.0.1:8788', 'localhost:8788'), true);
  assert.equal(allowedLlmOrigin('http://localhost:8788', 'localhost:8788'), true);
  assert.equal(allowedLlmOrigin('http://127.0.0.1', 'localhost'), true, '80 端口的 Host 没有端口号');
  for (const bad of [
    'http://127.0.0.1:8789', 'https://127.0.0.1:8788', 'http://evil.example:8788',
    'http://localhost.evil.example:8788', 'http://127.0.0.1', 'null', '',
  ]) {
    assert.equal(allowedLlmOrigin(bad, 'localhost:8788'), false, bad);
  }
});

// ── 接线：起真服务 ────────────────────────────────────────────────────────

let sandbox;
let upstream;
let upstreamUrl;
const hits = [];
/** 上游的回应方式；要用到上游的用例自己设，没设就说明有请求不该到这里。 */
let respond = (res) => { res.writeHead(500); res.end('unexpected upstream hit'); };

before(async () => {
  sandbox = await createServeSandbox({ copy: ['lib'], cached: ['stub'] });
  upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const hit = { method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      hits.push(hit);
      respond(res, hit);
    });
  });
  await new Promise((r) => { upstream.listen(0, '127.0.0.1', r); });
  upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1/chat/completions`;
});

after(async () => {
  await new Promise((r) => { upstream?.close(r) || r(); });
  await sandbox.cleanup();
});

async function withLab({ file = null, env = {}, log = () => {} } = {}, fn) {
  // llm.local.json 是起服务时才读的本机配置档；用例之间靠覆盖写来隔离。
  await sandbox.writeLlmConfig(file || {});
  const lab = await sandbox.serve.createInkLabServer({ input: sandbox.appDir, port: 0, env, log });
  try { return await fn(lab); } finally { await lab.close(); }
}

const forward = (lab, body, headers = {}) => fetch(new URL('/llm/chat/completions', lab.url), {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body,
});
const llmBlock = async (lab) => (await (await fetch(new URL('/api/manifest', lab.url))).json()).llm;

test('配了 requestDefaults：页面的 endpoint 改指本机转发路由，密钥读自密钥文件且 apiKeyFile 不外露', async () => {
  const keyFile = join(sandbox.scratch, 'key.txt');
  await writeFile(keyFile, ' file-key \n');
  const file = { endpoint: upstreamUrl, model: 'local-model', apiKeyFile: keyFile, requestDefaults: { enable_thinking: false } };
  await withLab({ file }, async (lab) => {
    // 域名刻意是 localhost 而不是页面同源的 127.0.0.1：引擎对同源 endpoint 不发请求。
    assert.deepEqual(await llmBlock(lab), {
      endpoint: `http://localhost:${lab.port}/llm/chat/completions`, model: 'local-model', apiKey: 'file-key',
    });
    assert.equal(lab.llmSummary, `${upstreamUrl} · local-model · 密钥已载入`);
  });
});

test('没配 requestDefaults：页面直接拿上游 endpoint；环境变量压过本地档', async () => {
  const file = { endpoint: 'http://file.example/v1/chat/completions', model: 'file-model', apiKey: 'file-key' };
  await withLab({ file }, async (lab) => {
    assert.deepEqual(await llmBlock(lab), { endpoint: file.endpoint, model: 'file-model', apiKey: 'file-key' });
  });
  const env = { INKLAB_LLM_MODEL: 'env-model', INKLAB_LLM_API_KEY: 'env-key' };
  await withLab({ file, env }, async (lab) => {
    assert.deepEqual(await llmBlock(lab), { endpoint: file.endpoint, model: 'env-model', apiKey: 'env-key' });
    assert.equal(lab.llmSummary, `${file.endpoint} · env-model · 密钥已载入`);
  });
  await withLab({ env: { INKLAB_LLM_ENDPOINT: file.endpoint } }, async (lab) => {
    assert.deepEqual(await llmBlock(lab), { endpoint: file.endpoint, model: null, apiKey: null });
    assert.equal(lab.llmSummary, `${file.endpoint} · 密钥缺失`);
  });
});

test('没配 endpoint：页面不带 endpoint，转发路由 503；本地档坏了就只看环境变量', async () => {
  await withLab({}, async (lab) => {
    assert.deepEqual(await llmBlock(lab), { endpoint: null, model: null, apiKey: null });
    assert.equal(lab.llmSummary, null);
    const res = await forward(lab, '{}');
    assert.equal(res.status, 503);
    assert.equal(await res.text(), 'LLM 未配置');
  });
  await writeFile(join(sandbox.tool, 'llm.local.json'), '{broken');
  const lab = await sandbox.serve.createInkLabServer({
    input: sandbox.appDir, port: 0, env: { INKLAB_LLM_MODEL: 'env-model' }, log: () => {},
  });
  try {
    assert.equal((await llmBlock(lab)).model, 'env-model');
  } finally {
    await lab.close();
  }
});

test('启动期的提醒：密钥文件读不到、endpoint 不是完整的 chat-completions URL', async () => {
  const lines = [];
  const missing = join(sandbox.scratch, 'no-such-key.txt');
  await withLab({ file: { endpoint: 'http://x.example/v1', apiKeyFile: missing }, log: (l) => lines.push(l) }, async (lab) => {
    assert.equal((await llmBlock(lab)).apiKey, null);
    assert.equal(lab.llmSummary, 'http://x.example/v1 · 密钥缺失');
  });
  assert.ok(lines.some((l) => l.startsWith(`[inklab] LLM 密钥文件读不到（${missing}）：`)), lines.join('\n'));
  assert.ok(lines.includes('[inklab] 提醒：LLM endpoint 要写完整的 chat-completions URL（引擎不拼路径）：http://x.example/v1'), lines.join('\n'));

  const quiet = [];
  await withLab({ file: { endpoint: upstreamUrl }, log: (l) => quiet.push(l) }, async () => {});
  assert.deepEqual(quiet.filter((l) => l.includes('LLM')), [], '完整的 URL 不提醒');
});

test('转发：只补请求体里缺的字段，Authorization 与 content-type 原样带给上游，状态码与响应头回传', async () => {
  const file = { endpoint: upstreamUrl, requestDefaults: { enable_thinking: false, temperature: 0.2 } };
  respond = (res) => { res.writeHead(201, { 'content-type': 'application/x-test' }); res.end('upstream-body'); };
  await withLab({ file }, async (lab) => {
    const before = hits.length;
    const res = await forward(lab, JSON.stringify({ messages: [], temperature: 0.9 }), { authorization: 'Bearer page-key' });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('content-type'), 'application/x-test');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(await res.text(), 'upstream-body');
    assert.equal(hits.length, before + 1);
    const hit = hits.at(-1);
    assert.equal(hit.method, 'POST');
    assert.deepEqual(JSON.parse(hit.body), { messages: [], temperature: 0.9, enable_thinking: false }, '引擎显式写的 temperature 不覆盖');
    assert.equal(hit.headers.authorization, 'Bearer page-key');
    assert.equal(hit.headers['content-type'], 'application/json');

    await forward(lab, 'not json');
    assert.equal(hits.at(-1).body, 'not json', '解不出 JSON 就原样转发');
    await forward(lab, JSON.stringify([1]));
    assert.equal(hits.at(-1).body, '[1]', '不是对象也原样转发');
  });
});

test('转发：上游的流式响应逐块回传；没配 requestDefaults 时请求体一字不改', async () => {
  respond = async (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: one\n\n');
    await new Promise((r) => { setTimeout(r, 30); });
    res.write('data: two\n\n');
    res.end('data: [DONE]\n\n');
  };
  await withLab({ file: { endpoint: upstreamUrl } }, async (lab) => {
    const body = '{"stream": true,  "messages":[]}';
    const res = await forward(lab, body);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const chunks = [];
    for await (const chunk of res.body) chunks.push(Buffer.from(chunk).toString('utf8'));
    assert.equal(chunks.join(''), 'data: one\n\ndata: two\n\ndata: [DONE]\n\n');
    assert.ok(chunks.length >= 2, '不是攒到最后一次吐出来');
    assert.equal(hits.at(-1).body, body);
  });
});

test('转发：上游连不上返回 502；转发路由只认 POST/OPTIONS', async () => {
  await withLab({ file: { endpoint: 'http://127.0.0.1:1/v1/chat/completions' } }, async (lab) => {
    const res = await forward(lab, '{}');
    assert.equal(res.status, 502);
    assert.match(await res.text(), /^LLM 上游失败：/);
  });
  await withLab({ file: { endpoint: upstreamUrl } }, async (lab) => {
    const before = hits.length;
    const get = await fetch(new URL('/llm/chat/completions', lab.url));
    assert.equal(get.status, 404);
    assert.equal(hits.length, before, 'GET 不转发');
  });
});
