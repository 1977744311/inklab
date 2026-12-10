// design-tokens.test.mjs — 设计系统的两条规则。host/theme.css 的头注释写着「颜色只在这里定义；
// 页面样式只引用变量」，这里让它会失败：样式里写死一个颜色，浅色/深色主题总有一边是错的，
// 改调色板时也会漏掉它。
//   1. theme.css 之外的样式表没有颜色字面量（#hex、rgb()/hsl() 一类函数、颜色名）。
//   2. 每个 var(--x) 都有出处：样式表里声明过，或脚本用 style.setProperty 设过。拼错变量名不会报错，
//      只会让那条声明悄悄失效。
//
// 现存的例外只有一个原因（Q-001）：players.html 不加载 theme.css，所以 players.css 自带一套暗色调色板，
// workbench-modes.css 给 var() 写的暗色回退值也是为那个页面留的（变量在那里不存在，回退值就是它的外观）。
// 例外按文件登记字面量个数——只许减、不许增；Q-001 解决后把这张表清空。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { ROOT, listFiles, listSources } from './support/sources.mjs';

const HOST = join(ROOT, 'host');

/** Q-001：players.html 没有主题令牌，这两份样式表自带的颜色字面量个数。 */
const UNTHEMED_PAGE_COLORS = Object.freeze({ 'players.css': 15, 'workbench-modes.css': 9 });

// CSS Color 4 的颜色名。`transparent`、`currentcolor` 不算：它们不是在挑一种颜色。
const COLOR_NAMES = ('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown '
  + 'burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod '
  + 'darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon '
  + 'darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey '
  + 'dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey '
  + 'honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral '
  + 'lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue '
  + 'lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine '
  + 'mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred '
  + 'midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid '
  + 'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple '
  + 'rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue '
  + 'slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow '
  + 'yellowgreen').split(' ');

const COLOR_LITERAL = new RegExp(
  String.raw`#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(|(?<![\w-])(?:${COLOR_NAMES.join('|')})(?![\w-])`,
  'gi',
);

/** 只看声明块里的内容（选择器里的 `#id` 不是颜色），字符串与 url() 的内容先抹掉。 */
function declarations(css) {
  const text = css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')
    .replace(/url\([^)]*\)/g, 'url()');
  return [...text.matchAll(/\{([^{}]*)\}/g)].map((match) => match[1]).join('\n');
}

const colorLiterals = (css) => declarations(css).match(COLOR_LITERAL) ?? [];
const variableNames = (css, pattern) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(pattern)].map((match) => match[1]);
const DECLARED_IN_CSS = /(--[\w-]+)\s*:/g;
const USED_IN_CSS = /var\(\s*(--[\w-]+)/g;
const SET_BY_SCRIPT = /setProperty\(\s*['"`](--[\w-]+)/g;

const stylesheets = (await listFiles(HOST)).filter((path) => path.endsWith('.css'));
const sheet = Object.fromEntries(await Promise.all(stylesheets.map(async (path) => [basename(path), await readFile(path, 'utf8')])));

test('颜色字面量的扫描器：只认声明块里的颜色，不把选择器 #id、变量名、字符串当颜色', () => {
  assert.deepEqual(colorLiterals('a { color: #fff; background: #1a2b3c; border-color: #abcd }'), ['#fff', '#1a2b3c', '#abcd']);
  assert.deepEqual(colorLiterals('a { box-shadow: 0 1px rgba(0, 0, 0, .1); color: HSL(0 0% 0%) }'), ['rgba(', 'HSL(']);
  assert.deepEqual(colorLiterals('a { color: white; background: RebeccaPurple }'), ['white', 'RebeccaPurple']);
  assert.deepEqual(colorLiterals('a { color: color(display-p3 1 0 0); background: color-mix(in srgb, var(--x) 50%, transparent) }'), ['color(']);
  assert.deepEqual(colorLiterals('a { color: var(--accent-green, #123) }'), ['#123']);
  // 不算颜色：选择器里的 id、变量名里的颜色词、字符串/url、透明与继承。
  assert.deepEqual(colorLiterals('#dead, #beef .face { color: var(--accent-green); content: "#fff red"; background: url(#abc) }'), []);
  assert.deepEqual(colorLiterals('a { color: transparent; border-color: currentColor; fill: inherit; outline-color: var(--focus) }'), []);
  // 嵌套的 at 规则：只读最里层的声明块。
  assert.deepEqual(colorLiterals('@media (min-width: 1px) { #red { color: black } } /* #fff */'), ['black']);
});

test('变量出处的扫描器：声明、引用（含带回退值与嵌套的写法）、脚本设置各认各的', () => {
  assert.deepEqual(variableNames('a { --x: 1; --y-z : var(--w); }', DECLARED_IN_CSS), ['--x', '--y-z']);
  assert.deepEqual(variableNames('a { b: var(--x); c: var( --y , 1px); d: var(--z, var(--w, #fff)); }', USED_IN_CSS),
    ['--x', '--y', '--z', '--w']);
  assert.deepEqual(variableNames("el.style.setProperty('--a', 1); el.style.setProperty(\"--b\", 2); x.setProperty(`--c`, 3)", SET_BY_SCRIPT),
    ['--a', '--b', '--c']);
  assert.deepEqual(variableNames('/* var(--ghost) */ a { b: var(--real) }', USED_IN_CSS), ['--real']);
});

test('样式表里确实有颜色字面量可守：theme.css 是唯一定义处，页面样式没有写死的颜色', () => {
  assert.ok(colorLiterals(sheet['theme.css']).length >= 40, 'theme.css 应该定义着整套调色板，扫描器不能是空转');
  for (const [name, css] of Object.entries(sheet)) {
    if (name === 'theme.css') continue;
    const found = colorLiterals(css);
    const allowed = UNTHEMED_PAGE_COLORS[name] ?? 0;
    assert.equal(found.length, allowed, allowed
      ? `${name} 的颜色字面量个数变了（登记 ${allowed}，现在 ${found.length}）：多出来的改引用 theme.css 的变量，少了的把本测试里的登记数改小（Q-001）`
      : `${name} 写了颜色字面量 ${[...new Set(found)].join('、')}：颜色只在 theme.css 定义，这里引用变量（缺的先在 theme.css 里加一个令牌）`);
  }
  for (const name of Object.keys(UNTHEMED_PAGE_COLORS)) {
    assert.ok(sheet[name], `${name} 已经不存在，把它从 UNTHEMED_PAGE_COLORS 里删掉`);
  }
});

test('每个 var(--x) 都有出处：样式表声明过，或脚本用 style.setProperty 设过', async () => {
  const declared = new Set();
  for (const css of Object.values(sheet)) for (const name of variableNames(css, DECLARED_IN_CSS)) declared.add(name);
  for (const path of await listSources(HOST)) {
    for (const name of variableNames(await readFile(path, 'utf8'), SET_BY_SCRIPT)) declared.add(name);
  }
  assert.ok(declared.size >= 40, '令牌表应有四十来项，扫描器不能是空转');
  for (const [name, css] of Object.entries(sheet)) {
    const missing = [...new Set(variableNames(css, USED_IN_CSS))].filter((variable) => !declared.has(variable));
    assert.deepEqual(missing, [], `${name} 引用了没人声明的变量：拼错了名字，这条声明会悄悄失效`);
  }
});
