// 页面 URL 参数的总表（lib/page-params.mjs）与代码对账。
// 参数名是散在十几个文件里的字符串，读的一边与写的一边、转发名单三处各写各的，拼错或漏登记不会有任何报错，
// 只是某个参数在某种切换路径上悄悄失效。这里扫描全仓库产品代码对 URLSearchParams 的读写，要求与登记表逐项一致。
// 扫描器读不出的写法见 searchParamNames 的注释；眼下唯一用到盲区的是 `e2e-doc`：读在 CDP 注入的 eval 文本里
// （lib/node/e2e-browser.mjs），靠写端（lib/node/e2e.mjs 的 buildPageUrl）撑住它的登记。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { relative, sep } from 'node:path';

import { PAGE_PARAMS, forwardedParams } from '../lib/page-params.mjs';
import { isProduct, searchParamNames } from './support/module-graph.mjs';
import { ROOT, isLocalState, listSources } from './support/sources.mjs';

/** 产品代码里读写的 URL 参数：名字 → 用到它的文件。 */
async function usedParams() {
  const used = new Map();
  for (const path of await listSources(ROOT, isLocalState)) {
    const file = relative(ROOT, path).split(sep).join('/');
    if (!isProduct(file)) continue;
    for (const name of searchParamNames(await readFile(path, 'utf8'))) {
      if (!used.has(name)) used.set(name, []);
      used.get(name).push(file);
    }
  }
  return used;
}

test('代码里读写的每个 URL 参数都登记在 PAGE_PARAMS，登记的每个参数也都有人用', async () => {
  const used = await usedParams();
  assert.ok(used.size > 10, '扫描器一个参数都没读到：规则失效了？');
  assert.deepEqual({
    未登记: [...used].filter(([name]) => !(name in PAGE_PARAMS)).map(([name, files]) => `${name}（${files.join('、')}）`),
    已无人用: Object.keys(PAGE_PARAMS).filter((name) => !used.has(name)),
  }, { 未登记: [], 已无人用: [] });
});

test('切换工作台模式带过去的是模拟器的运行配置，按登记顺序；座位身份与一次性动作不带', () => {
  assert.equal(
    String(forwardedParams('?probe=1&llm-model=m&cassette=e2e/cassettes/x.json&llm=replay&netguard=0&bluetooth=computer&camera=computer'
      + '&lighting=low-light&preview=optical&players=3&runtimes=a,b&runtime=r')),
    'runtime=r&runtimes=a%2Cb&players=3&preview=optical&lighting=low-light&camera=computer&bluetooth=computer'
      + '&netguard=0&llm=replay&cassette=e2e%2Fcassettes%2Fx.json&llm-model=m&probe=1',
  );
  // 重复的参数取第一个；空值也带
  assert.equal(String(forwardedParams('?llm=replay&runtimes=a&probe=&llm=off')), 'runtimes=a&llm=replay&probe=');
  assert.equal(String(forwardedParams('?widget=w&player=2&player-count=4&embedded=1&hybrid-seat=1&simulator=1&clear-cache=1&e2e-doc=t&unknown=1')), '');
  assert.equal(String(forwardedParams('')), '');
});
