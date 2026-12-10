// /api/manifest 与路由表：宿主页面（host/）和 e2e runner 读取工程信息、取文件的唯一入口。
// 字段名与路由前缀是它们之间的契约，写歪了不会当场报错（页面只是少一块内容），所以起真服务钉住。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createServeSandbox, laneRow } from './support/serve-sandbox.mjs';

let sandbox;
let appDir;

const APP_FILES = {
  'app.json': JSON.stringify({ appId: 'manifest-app', pages: ['pages/home/index'] }),
  'app.js': 'App({});',
  'pages/home/index.ink': '<view/>',
  'e2e/scenarios/flow.mjs': 'export default {};',
  'e2e/scenarios/flow.test.mjs': '// 测试文件不算场景',
  'e2e/scenarios/nested/deep.mjs': '// 场景只认顶层',
  'e2e/cassettes/talk.json': '{}',
  'e2e/baselines/home.png': 'png',
  'e2e/baselines/home.json': '{}',
  'e2e/traces/walk.json': '{}',
};

async function populate(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
}

before(async () => {
  sandbox = await createServeSandbox({ copy: ['lib', 'host', 'scenarios'], cached: ['stub'] });
  appDir = sandbox.appDir;
  await populate(appDir, APP_FILES);
});

after(async () => {
  await sandbox.cleanup();
});

/** 起服务、跑 fn、关服务。 */
async function withLab(opts, fn) {
  const lab = await sandbox.serve.createInkLabServer({ input: appDir, port: 0, env: {}, log: () => {}, ...opts });
  try { return await fn(lab); } finally { await lab.close(); }
}

const get = (lab, path, init) => fetch(new URL(path, lab.url), init);
const manifestOf = async (lab) => (await get(lab, '/api/manifest')).json();

test('manifest 顶层字段与口径：宿主页面和 e2e runner 都按这些名字读', async () => {
  await withLab({}, async (lab) => {
    const res = await get(lab, '/api/manifest');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const info = await res.json();

    assert.deepEqual(Object.keys(info).sort(), [
      'appId', 'compare', 'config', 'e2e', 'engine', 'llm', 'manifest', 'problems',
      'runtimeAliases', 'runtimeDefault', 'runtimes', 'source',
    ]);
    assert.equal(info.appId, 'inklab-local');
    assert.equal(info.compare, null);
    assert.deepEqual(info.problems, []);
    // bundle 只含引擎要吃的文件；e2e 资产（场景/录像/基线/轨迹）单列，不进 bundle。
    assert.deepEqual(info.manifest, ['app.js', 'app.json', 'pages/home/index.ink']);
    assert.deepEqual(info.e2e, {
      scenarios: ['e2e/scenarios/flow.mjs'], // 测试文件与子目录里的 .mjs 都不算场景
      cassettes: ['e2e/cassettes/talk.json'],
      baselines: ['e2e/baselines/home.json', 'e2e/baselines/home.png'],
      traces: ['e2e/traces/walk.json'],
    });
    assert.equal(info.source.type, 'directory');
    assert.equal(info.source.name, 'app');
    assert.deepEqual(info.config.allowExternal, []);
    assert.equal(info.config.players, 1);
    // 兼容面：它是浏览器里每个玩家席位的存储前缀，换了算法等于让用户已存的数据全部「消失」。
    assert.equal(info.config.storageNamespace, `inklab-${createHash('sha256').update(info.source.path).digest('hex').slice(0, 16)}`);
    assert.deepEqual(info.llm, { endpoint: null, model: null, apiKey: null });
    assert.deepEqual(info.engine, { version: '9.9.9', build: null, wasmSha256: 'b'.repeat(64) });
  });
});

test('createInkLabServer 的返回值：脚本和 CLI 用到的字段', async () => {
  await withLab({}, async (lab) => {
    assert.deepEqual(Object.keys(lab).sort(), [
      'close', 'deviceUrl', 'input', 'llmSummary', 'port', 'server', 'sourceType', 'url', 'watching',
    ]);
    assert.equal(lab.url, `http://127.0.0.1:${lab.port}/`);
    assert.equal(lab.deviceUrl, `http://127.0.0.1:${lab.port}/device`);
    assert.equal(lab.sourceType, 'directory');
    assert.equal(lab.llmSummary, null);
  });
});

test('manifest 里的 appId / players / 应用配置 / 对照工程', async () => {
  const other = join(sandbox.scratch, 'other');
  await populate(other, { ...APP_FILES, 'app.js': 'App({ changed: true });', 'extra.js': '//' });
  await writeFile(join(appDir, 'inklab.config.json'), JSON.stringify({ allowExternal: ['example.com'], sensorProfile: 'rokid-rg1' }));
  try {
    await withLab({ env: { INKLAB_APP_ID: 'custom-id' }, players: 3, allowExternal: ['api.test/*'], compareWith: other }, async (lab) => {
      const info = await manifestOf(lab);
      assert.equal(info.appId, 'custom-id');
      assert.equal(info.config.players, 3);
      assert.deepEqual(info.config.allowExternal, ['example.com', 'api.test/*'], '配置文件与命令行的放行模式合并');
      assert.equal(info.config.sensorProfile, 'rokid-rg1');
      assert.equal(info.compare.source.type, 'directory');
      assert.equal(info.compare.files.equal, false);
      assert.deepEqual(info.compare.files.added, ['extra.js']);
      assert.deepEqual(info.compare.files.changed, ['app.js']);
    });
  } finally {
    await writeFile(join(appDir, 'inklab.config.json'), '{}');
  }
});

test('manifest 里的运行时：清单里本机没缓存的 lane 也列出（available:false），服务端内部字段不外露', async () => {
  await sandbox.writeLock([laneRow('stub'), laneRow('missing', { cacheDir: 'x', glueUrl: 'https://x/g.js', wasmUrl: 'https://x/e.wasm' })]);
  try {
    await withLab({}, async (lab) => {
      const info = await manifestOf(lab);
      assert.deepEqual(info.runtimes.map((r) => [r.id, r.available]), [['stub', true], ['missing', false]]);
      for (const runtime of info.runtimes) {
        for (const internal of ['cacheDir', 'glueUrl', 'wasmUrl']) assert.equal(internal in runtime, false, internal);
      }
      assert.equal(info.runtimeDefault, 'stub');
    });
  } finally {
    await sandbox.writeLock([laneRow('stub')]);
  }
});

test('路由表：各前缀指向各自的根，类型正确，缓存头统一 no-store', async () => {
  await withLab({}, async (lab) => {
    const expectFile = async (path, type, contains) => {
      const res = await get(lab, path);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('content-type'), type, path);
      assert.equal(res.headers.get('cache-control'), 'no-store', path);
      if (contains !== undefined) assert.match(await res.text(), contains, path);
    };
    await expectFile('/app/pages/home/index.ink', 'text/plain; charset=utf-8', /<view\/>/);
    await expectFile('/app/e2e/baselines/home.png', 'image/png');
    await expectFile('/project-scenarios/flow.mjs', 'text/javascript; charset=utf-8', /export default/);
    await expectFile('/runtimes/stub/engine.wasm', 'application/wasm', /stub/);
    await expectFile('/engine/ink-glue.js', 'text/javascript; charset=utf-8', /stub/); // 默认 lane 的旧入口
    await expectFile('/host/lib/bundle.mjs', 'text/javascript; charset=utf-8', /buildManifest/);
    await expectFile('/host/inklab.js', 'text/javascript; charset=utf-8');
    await expectFile('/scenarios/index.mjs', 'text/javascript; charset=utf-8');
  });
});

test('路由表：找不到的一律 404，不外泄', async () => {
  await withLab({}, async (lab) => {
    for (const path of ['/app/nope.js', '/app/', '/project-scenarios/nope.mjs', '/nope', '/host/nope.js', '/scenarios/nope.mjs']) {
      assert.equal((await get(lab, path)).status, 404, path);
    }
    const unknown = await get(lab, '/runtimes/nope/engine.wasm');
    assert.equal(unknown.status, 404);
    assert.equal(await unknown.text(), 'runtime not available');
    assert.equal((await get(lab, '/runtimes/stub/nope.bin')).status, 404, '没有这个文件');
  });
});

test('页面路由：玩家数不合法是 400 并带原因，不是兜底的 500', async () => {
  await withLab({}, async (lab) => {
    for (const bad of ['junk', '0', '7', '1.5', '']) {
      const res = await get(lab, `/?players=${bad}`);
      assert.equal(res.status, 400, `players=${JSON.stringify(bad)}`);
      assert.match(await res.text(), /1–6/, '说清楚合法范围');
    }
    assert.equal((await get(lab, '/index.html?players=9')).status, 400, '/index.html 同一个入口');
    assert.equal((await get(lab, '/?players=6')).status, 200, '合法的上界照常');
  });
});

test('页面路由：/ 按玩家数选页，/device 是真机工作台', async () => {
  await withLab({}, async (lab) => {
    const title = async (path) => /<title>([^<]*)<\/title>/.exec(await (await get(lab, path)).text())?.[1];
    assert.equal(await title('/'), 'InkLab');
    assert.equal(await title('/index.html'), 'InkLab');
    assert.equal(await title('/?players=2'), 'InkLab · 多玩家');
    assert.equal(await title('/?players=2&player=1'), 'InkLab', '玩家页自己（带 player）回到单机页');
    assert.equal(await title('/device'), 'InkLab · USB 真机');
    assert.equal(await title('/device/'), 'InkLab · USB 真机');
  });
  await withLab({ players: 2 }, async (lab) => {
    assert.equal(/<title>([^<]*)<\/title>/.exec(await (await get(lab, '/')).text())?.[1], 'InkLab · 多玩家', '--players 是缺省玩家数');
  });
});
