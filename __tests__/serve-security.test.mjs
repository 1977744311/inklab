// serve 的入口校验与错误边界：Host（挡 DNS 重绑定）、跨站子资源、LLM 转发路由的 Origin 白名单，
// 以及「一个坏请求不许带走整个服务」。这些都是 HTTP 层的行为，得起真服务、发真请求才测得到。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServeSandbox } from './support/serve-sandbox.mjs';
import { FOREIGN_HOSTS, LOOPBACK_HOSTS } from './support/loopback-hosts.mjs';

const FIXTURE_AIX = new URL('../fixtures/minimal.aix', import.meta.url).pathname;

let sandbox;
let serve; // serve.mjs 的导出：从沙箱副本动态 import，ROOT 随之是那份副本
let upstream;
let lab;
const upstreamHits = [];

// 一次性的文本回复（403/404/400/500/502/503）都该是这个类型，没有例外。
const TEXT = 'text/plain; charset=utf-8';

/** 发真 HTTP；node:http 允许自己指定 Host，fetch 不行，而伪造 Host 正是这里要测的。 */
function request({ port = lab.port, method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error(`请求超时：${method} ${path}`)));
    req.end(body);
  });
}

before(async () => {
  sandbox = await createServeSandbox({ copy: ['lib', 'host', 'scenarios'], cached: ['stub'] });
  ({ serve } = sandbox);

  // 假上游：记下每次到达的请求。「被拒的请求一次都不许到这里」是 Origin 白名单的实质。
  upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      upstreamHits.push({ authorization: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });
  });
  await new Promise((r) => { upstream.listen(0, '127.0.0.1', r); });

  lab = await serve.createInkLabServer({
    input: sandbox.appDir,
    port: 0,
    env: { INKLAB_LLM_ENDPOINT: `http://127.0.0.1:${upstream.address().port}/v1/chat/completions` },
  });
});

after(async () => {
  await lab?.close();
  await new Promise((r) => { upstream?.close(r) || r(); });
  await sandbox?.cleanup();
});

test('合法 Host（127.0.0.1 / localhost）照常服务', async () => {
  for (const host of [`127.0.0.1:${lab.port}`, `localhost:${lab.port}`, ...LOOPBACK_HOSTS]) {
    for (const path of ['/', '/api/manifest', '/app/app.json', '/host/inklab.js', '/host/lib/bundle.mjs', '/engine/ink-glue.js']) {
      const r = await request({ path, headers: { host } });
      assert.equal(r.status, 200, `${host} ${path}`);
    }
  }
});

test('Host 不是回环名（DNS 重绑定）：所有路由一律 403', async () => {
  const hits = upstreamHits.length;
  const routes = [
    '/', '/api/manifest', '/api/watch', '/app/app.json', '/host/inklab.js',
    '/runtimes/stub/ink-glue.js', '/engine/ink-glue.js', '/api/device/status', '/device',
  ];
  for (const host of [`evil.example:${lab.port}`, `127.0.0.1.evil.example:${lab.port}`, 'localhost.evil.example', ...FOREIGN_HOSTS]) {
    for (const path of routes) {
      const r = await request({ path, headers: { host } });
      assert.equal(r.status, 403, `${host} ${path}`);
    }
    // LLM 转发路由：预检和真请求都不行，而且请求到不了上游。
    const pre = await request({ method: 'OPTIONS', path: '/llm/chat/completions', headers: { host } });
    assert.equal(pre.status, 403, `${host} OPTIONS /llm`);
    const post = await request({
      method: 'POST', path: '/llm/chat/completions', headers: { host, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(post.status, 403, `${host} POST /llm`);
  }
  assert.equal(upstreamHits.length, hits, '伪造 Host 的请求不许到达 LLM 上游');
});

test('跨站的子资源请求被拒；顶层导航与同源请求放行', async () => {
  const cross = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' };
  assert.equal((await request({ path: '/app/app.json', headers: cross })).status, 403);
  assert.equal((await request({ path: '/host/inklab.js', headers: cross })).status, 403);

  // 在别的网页里点链接打开宿主：跨站，但是顶层导航，什么也读不到。
  const nav = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  assert.equal((await request({ path: '/', headers: nav })).status, 200);

  for (const site of ['same-origin', 'same-site', 'none']) {
    assert.equal((await request({ path: '/app/app.json', headers: { 'sec-fetch-site': site } })).status, 200, site);
  }
});

test('LLM 转发路由：只认宿主页面自己的 Origin，预检不再回 *', async () => {
  const hits = upstreamHits.length;
  const pageOrigin = `http://127.0.0.1:${lab.port}`;
  const host = `localhost:${lab.port}`; // 页面按 localhost 访问转发路由（见 /api/manifest 的注释）

  const pre = await request({
    method: 'OPTIONS',
    path: '/llm/chat/completions',
    headers: {
      host, origin: pageOrigin, 'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type',
    },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers['access-control-allow-origin'], pageOrigin, '回的是页面自己的 Origin，不是 *');
  assert.match(pre.headers['access-control-allow-headers'], /authorization/, 'Authorization 得显式放行，* 管不到它');
  assert.match(pre.headers.vary, /origin/i);

  // 页面真正的 POST。localhost 与 127.0.0.1 在浏览器看来不同站，所以带 cross-site——这条路由不能套跨站检查。
  const ok = await request({
    method: 'POST',
    path: '/llm/chat/completions',
    headers: {
      host, origin: pageOrigin, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors',
      authorization: 'Bearer page-key', 'content-type': 'application/json',
    },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['access-control-allow-origin'], pageOrigin);
  assert.equal(upstreamHits.length, hits + 1);
  assert.equal(upstreamHits.at(-1).authorization, 'Bearer page-key', 'Authorization 原样带给上游');

  // 别的网页（含同机别的端口）：拒绝，不回任何 CORS 头，更重要的是到不了上游。
  const foreign = [
    'https://evil.example', `http://evil.example:${lab.port}`, `http://127.0.0.1:${lab.port + 1}`,
    `https://127.0.0.1:${lab.port}`, 'http://127.0.0.1', 'null',
  ];
  for (const origin of foreign) {
    const preflight = await request({
      method: 'OPTIONS', path: '/llm/chat/completions', headers: { host, origin },
    });
    assert.equal(preflight.status, 403, `预检 ${origin}`);
    assert.equal(preflight.headers['access-control-allow-origin'], undefined, origin);
    const post = await request({
      method: 'POST', path: '/llm/chat/completions', headers: { host, origin, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(post.status, 403, `POST ${origin}`);
    assert.equal(post.headers['access-control-allow-origin'], undefined, origin);
  }
  assert.equal(upstreamHits.length, hits + 1, '被拒的跨域请求一次都不许到达上游');

  // 没有 Origin 的是非浏览器客户端（curl 之类）：不归 CORS 管，照常转发，也不回 CORS 头。
  const plain = await request({
    method: 'POST', path: '/llm/chat/completions', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['access-control-allow-origin'], undefined);
  assert.equal(upstreamHits.length, hits + 2);
});

test('lib/node/ 不下发给浏览器，大小写与百分号编码都绕不过去', async () => {
  for (const path of [
    '/host/lib/node/serve.mjs', '/host/lib/NODE/serve.mjs', '/host/lib/%6eode/serve.mjs', '/host/lib/node%2fserve.mjs',
  ]) {
    assert.equal((await request({ path })).status, 404, path);
  }
});

test('目录穿越与畸形编码一律拒绝，而且服务不死', async () => {
  for (const path of [
    '/host/..%2f..%2fpackage.json', '/host/%E0%A4%A', '/host/%',
    '/runtimes/stub/%E0%A4%A', '/engine/%E0%A4%A',
  ]) {
    assert.equal((await request({ path })).status, 403, path);
  }
  // %2e%2e 会被 URL 解析当成点段直接折叠成 /package.json，到不了 safeJoin；总之不能是 200。
  const folded = await request({ path: '/host/%2e%2e/%2e%2e/package.json' });
  assert.ok([403, 404].includes(folded.status), `实际 ${folded.status}`);
  assert.equal((await request({ path: '/' })).status, 200, '畸形请求之后服务还在');
});

test('请求处理里抛错只让这一个请求失败，服务不退出', async () => {
  const aix = join(sandbox.scratch, 'broken.aix');
  await copyFile(FIXTURE_AIX, aix);
  const lines = [];
  const second = await serve.createInkLabServer({ input: aix, port: 0, env: {}, log: (l) => lines.push(l) });
  try {
    // 服务跑着的时候工程包损坏了：下一次 /api/manifest 的 refresh() 会抛。
    await writeFile(aix, 'not a zip');
    const bad = await request({ port: second.port, path: '/api/manifest' });
    assert.equal(bad.status, 500);
    assert.equal(bad.headers['content-type'], TEXT);
    assert.equal(bad.body, 'internal error', '响应里不带内部细节（可能含本机路径）');
    assert.ok(lines.some((l) => l.includes('请求失败') && l.includes('/api/manifest')), '细节进日志');
    assert.equal((await request({ port: second.port, path: '/' })).status, 200, '出错之后服务还在');
  } finally {
    await second.close();
  }
});

// 这些文本回复散在 serve / serve-static / serve-llm 里，状态码、类型与响应体是页面和脚本读得到的契约，按字节钉住。
test('一次性的文本回复：状态码、content-type、响应体', async () => {
  const cross = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' };
  const foreignLlm = { origin: 'https://evil.example', 'content-type': 'application/json' };
  const cases = [
    ['非本机 Host', { path: '/', headers: { host: `evil.example:${lab.port}` } }, 403, TEXT, 'forbidden: host'],
    ['跨站子资源', { path: '/app/app.json', headers: cross }, 403, TEXT, 'forbidden: cross-site'],
    ['转发路由的 Origin', { method: 'POST', path: '/llm/chat/completions', headers: foreignLlm, body: '{}' }, 403, TEXT, 'forbidden: origin'],
    ['没有这条路由', { path: '/nope' }, 404, TEXT, 'not found'],
    ['工程里没有这个文件', { path: '/app/nope.js' }, 404, TEXT, 'not found'],
    ['宿主里没有这个文件', { path: '/host/nope.js' }, 404, TEXT, 'not found'],
    ['没有这条 lane', { path: '/runtimes/nope/engine.wasm' }, 404, TEXT, 'runtime not available'],
    ['lane 路径越界', { path: '/runtimes/stub/%E0%A4%A' }, 403, TEXT, 'forbidden'],
    ['宿主路径越界', { path: '/host/%' }, 403, TEXT, 'forbidden'],
    ['lib/node 不下发', { path: '/host/lib/node/serve.mjs' }, 404, TEXT, 'not found'],
  ];
  for (const [label, opts, status, type, body] of cases) {
    const r = await request(opts);
    assert.deepEqual([r.status, r.headers['content-type'], r.body], [status, type, body], label);
  }
  const players = await request({ path: '/?players=9' });
  assert.deepEqual([players.status, players.headers['content-type']], [400, TEXT]);
  assert.match(players.body, /1–6/, '说清楚合法范围');
});

test('LLM 转发路由答不了：没配置 503、上游连不上 502，都是文本；有 Origin 才带 CORS 头', async () => {
  const dead = http.createServer();
  await new Promise((r) => { dead.listen(0, '127.0.0.1', r); });
  const deadPort = dead.address().port;
  await new Promise((r) => { dead.close(r); });
  const cases = [
    [{}, 503, /^LLM 未配置$/],
    [{ INKLAB_LLM_ENDPOINT: `http://127.0.0.1:${deadPort}/v1/chat/completions` }, 502, /^LLM 上游失败：/],
  ];
  for (const [env, status, body] of cases) {
    const server = await serve.createInkLabServer({ input: sandbox.appDir, port: 0, env, log: () => {} });
    try {
      const post = (headers) => request({
        port: server.port, method: 'POST', path: '/llm/chat/completions', body: '{}',
        headers: { 'content-type': 'application/json', ...headers },
      });
      const origin = `http://127.0.0.1:${server.port}`;
      const browser = await post({ host: `localhost:${server.port}`, origin });
      assert.deepEqual([browser.status, browser.headers['content-type']], [status, TEXT]);
      assert.match(browser.body, body);
      assert.deepEqual(
        ['access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers', 'vary']
          .map((name) => browser.headers[name]),
        [origin, 'POST, OPTIONS', 'authorization, content-type', 'origin'],
      );
      const curl = await post({});
      assert.deepEqual([curl.status, curl.headers['content-type']], [status, TEXT]);
      assert.match(curl.body, body);
      assert.equal(curl.headers['access-control-allow-origin'], undefined, '没有 Origin 的客户端不归 CORS 管');
    } finally {
      await server.close();
    }
  }
});

test('响应头已经发出去之后出错：状态码改不了，只能把这条响应收尾', async () => {
  // 假上游先回 200 和一段流、再把连接掐断：转发到一半失败。
  const broken = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: partial\n\n');
      setTimeout(() => res.socket.destroy(), 30);
    });
  });
  await new Promise((r) => { broken.listen(0, '127.0.0.1', r); });
  const lines = [];
  const server = await serve.createInkLabServer({
    input: sandbox.appDir, port: 0, log: (l) => lines.push(l),
    env: { INKLAB_LLM_ENDPOINT: `http://127.0.0.1:${broken.address().port}/v1/chat/completions` },
  });
  try {
    const r = await request({
      port: server.port, method: 'POST', path: '/llm/chat/completions', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(r.status, 200, '已经发出去的状态码改不了');
    assert.equal(r.body, 'data: partial\n\ninternal error', '已转发的部分原样保留，末尾补一句 internal error 收尾');
    assert.ok(lines.some((l) => l.includes('请求失败') && l.includes('/llm/chat/completions')), '细节进日志');
    assert.equal((await request({ port: server.port, path: '/' })).status, 200, '出错之后服务还在');
  } finally {
    await server.close();
    await new Promise((r) => { broken.close(r); });
  }
});
