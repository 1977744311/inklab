// 仓库级机器规则：把已经确立的工程规范变成会失败的测试，防止已消除的混乱被悄悄带回来。
// 与 boundaries.test.mjs（浏览器/Node 分层）、host-modules.test.mjs（宿主模块图）互补。
// 治理背景与决策见 docs/architecture/。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, relative } from 'node:path';

import { ROOT, listFiles } from './support/sources.mjs';

const LOCAL_STATE = /(^|[\\/])(node_modules|\.git|\.engine|\.runs)([\\/]|$)/;
const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.aix', '.wasm', '.ttf', '.otf']);

test('文本源码里不许有 NUL 字节：它会让 git / rg / diff 把整个文件当二进制，改动再也看不见', async () => {
  const files = (await listFiles(ROOT, (path) => LOCAL_STATE.test(path.slice(ROOT.length))))
    .filter((path) => !BINARY_EXTENSIONS.has(extname(path).toLowerCase()));
  assert.ok(files.length > 100, `扫描到的文件太少（${files.length}），目录结构变了？`);
  const offenders = [];
  for (const file of files) {
    if ((await readFile(file)).includes(0)) offenders.push(relative(ROOT, file));
  }
  assert.deepEqual(offenders, [], '需要 NUL 作分隔符时写转义 \\0，不要把字面 NUL 存进源码');
});
