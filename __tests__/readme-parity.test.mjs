// README.md 与 README.zh-CN.md 同步（AGENTS.md：用户可见的行为或旗标变了，两份一起改）。
// 译文不可能逐字对照，但下面这些东西与语言无关，漂移了就是其中一份写错了：
// 章节层级、命令行旗标、命令名、环境变量、引用的仓库路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8');
const [en, zh] = await Promise.all([read('README.md'), read('README.zh-CN.md')]);

const withoutFences = (text) => text.replace(/^```[\s\S]*?^```/gm, '');
const unique = (text, pattern) => [...new Set(text.match(pattern) ?? [])].sort();

const CHECKS = {
  '章节层级（顺序与个数）': (text) => [...withoutFences(text).matchAll(/^(#{1,6}) /gm)].map((m) => m[1].length),
  '命令行旗标': (text) => unique(text, /--[a-z][a-z0-9-]*/g),
  '命令名': (text) => unique(text, /\binklab(?:-[a-z0-9]+)*\b/g),
  '环境变量': (text) => unique(text, /\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b/g),
  '引用的仓库路径': (text) => unique(text, /\b(?:docs|lib|host|bin|fixtures|scenarios)\/[A-Za-z0-9_./-]+/g),
};

for (const [name, extract] of Object.entries(CHECKS)) {
  test(`两份 README 的${name}一致`, () => {
    const expected = extract(en);
    assert.ok(expected.length > 0, `README.md 里一个「${name}」都没抽到：抽取规则失效了？`);
    assert.deepEqual(extract(zh), expected);
  });
}
