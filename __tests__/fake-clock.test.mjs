// fake-clock.test.mjs — 测试共用的假钟（support/fake-clock.mjs）。它是许多能力测试的计时基础，
// 它自己错了，那些测试要么假绿要么随机红，所以先把它的口径钉死。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { createFakeClock } from './support/fake-clock.mjs';
import { ROOT, listSources, stripComments } from './support/sources.mjs';

test('tick：按到点先后触发，同一时刻按登记先后，窗口外的不触发，时间停在窗口末尾', () => {
  const clock = createFakeClock({ start: 1_000 });
  const fired = [];
  clock.setTimeout(() => fired.push(['c', clock.now()]), 30);
  clock.setTimeout(() => fired.push(['a', clock.now()]), 10);
  clock.setTimeout(() => fired.push(['b', clock.now()]), 10);
  clock.setTimeout(() => fired.push(['late', clock.now()]), 51);
  assert.equal(clock.now(), 1_000);

  clock.tick(50);
  assert.deepEqual(fired, [['a', 1_010], ['b', 1_010], ['c', 1_030]], '回调里看到的是它自己的到点时刻');
  assert.equal(clock.now(), 1_050);
  assert.equal(clock.pending(), 1);
  clock.tick(1);
  assert.deepEqual(fired.at(-1), ['late', 1_051]);
  assert.equal(clock.pending(), 0);
});

test('tick：触发过程中新排的定时器，落在窗口内就在同一次拨表里跑完（链式排程）', () => {
  const clock = createFakeClock();
  const seen = [];
  const every20 = () => { seen.push(clock.now()); clock.setTimeout(every20, 20); };
  clock.setTimeout(every20, 20);
  clock.tick(100);
  assert.deepEqual(seen, [20, 40, 60, 80, 100]);
  assert.equal(clock.pending(), 1, '下一只排在 120，还没到');
});

test('tick：回调里摘掉同一窗口内还没到点的定时器，它就不再触发（去抖的常见写法）', () => {
  const clock = createFakeClock();
  const fired = [];
  let victim = 0;
  clock.setTimeout(() => { fired.push('a'); clock.clearTimeout(victim); }, 10);
  victim = clock.setTimeout(() => fired.push('b'), 20);
  clock.tick(100);
  assert.deepEqual(fired, ['a']);
  assert.equal(clock.pending(), 0);
});

test('clearTimeout 摘掉还没触发的；延迟被钳到不小于 0，脏值按 0 处理，拨表量为负也不倒退', () => {
  const clock = createFakeClock({ start: 5 });
  const fired = [];
  const id = clock.setTimeout(() => fired.push('cleared'), 10);
  clock.clearTimeout(id);
  clock.clearTimeout(9999); // 不存在的句柄不报错
  clock.setTimeout(() => fired.push('nan'), Number.NaN);
  clock.setTimeout(() => fired.push('negative'), -50);
  clock.setTimeout(() => fired.push('text'), '7');
  clock.tick(0);
  assert.deepEqual(fired, ['nan', 'negative'], '负延迟按 0 算：和同刻的按登记先后，不会插到前面去');
  assert.equal(clock.now(), 5, '负延迟不会让时间倒退');
  clock.tick(-100);
  assert.equal(clock.now(), 5, '拨表量为负同样不倒退');
  clock.tick(100);
  assert.deepEqual(fired, ['nan', 'negative', 'text'], '被摘掉的那只走过它的到点时刻也没有触发');
  assert.equal(clock.pending(), 0);
});

test('advance：每个定时器之后排空 await 链，拨完立刻就能断言；tick 不排空', async () => {
  const clock = createFakeClock();
  const log = [];
  const chain = async (label) => {
    await new Promise((resolve) => { clock.setTimeout(resolve, 10); });
    await null; await null; await null; await null; await null; await null; await null; await null; await null; await null;
    log.push(label);
  };
  chain('advance');
  await clock.advance(10);
  assert.deepEqual(log, ['advance'], '长长一串 await 也已经跑完');

  chain('tick');
  clock.tick(10);
  assert.deepEqual(log, ['advance'], 'tick 只管同步触发，await 链还没来得及跑');
  await clock.advance(0);
  assert.deepEqual(log, ['advance', 'tick']);
});

test('advance：回调里新排的定时器同样在窗口内跑完，且返回时时间停在窗口末尾', async () => {
  const clock = createFakeClock();
  const seen = [];
  const again = () => { seen.push(clock.now()); if (seen.length < 3) clock.setTimeout(again, 15); };
  clock.setTimeout(again, 15);
  await clock.advance(100);
  assert.deepEqual(seen, [15, 30, 45]);
  assert.equal(clock.now(), 100);
});

test('advance：定时器是在 await 之后才排出来的（被测代码里 sleep 套 sleep），也在窗口内跑完', async () => {
  const clock = createFakeClock();
  const seen = [];
  (async () => {
    await clock.sleep(10);
    seen.push(clock.now());
    await clock.sleep(10); // 第一觉醒来之后才排，tick 做不到，advance 每只之后排空才行
    seen.push(clock.now());
  })();
  await clock.advance(30);
  assert.deepEqual(seen, [10, 20]);
});

test('sleep：到点才放行，没到点的一直悬着', async () => {
  const clock = createFakeClock();
  const woke = [];
  clock.sleep(30).then(() => woke.push(30));
  clock.sleep(10).then(() => woke.push(10));
  await clock.advance(9);
  assert.deepEqual(woke, []);
  await clock.advance(1);
  assert.deepEqual(woke, [10]);
  await clock.advance(100);
  assert.deepEqual(woke, [10, 30], '按到点先后放行');
});

test('fireNext：只触发最早的一只，时间多走 lateBy 且不倒退；没有定时器返回 false', () => {
  const clock = createFakeClock({ start: 100 });
  const fired = [];
  clock.setTimeout(() => fired.push(['second', clock.now()]), 50);
  clock.setTimeout(() => fired.push(['first', clock.now()]), 20);

  assert.equal(clock.fireNext(200), true);
  assert.deepEqual(fired, [['first', 320]], '最早的先触发，时间 = 到点时刻 + 迟到量');
  assert.equal(clock.fireNext(), true);
  assert.deepEqual(fired.at(-1), ['second', 320], '已经走过了它的到点时刻，时间不倒退');
  assert.equal(clock.fireNext(), false);
  assert.equal(clock.pending(), 0);
});

test('fireNext：同一时刻的按登记先后；晚到之后，其余已过期的定时器被 tick 触发时时间也不倒退', () => {
  const clock = createFakeClock({ start: 100 });
  const fired = [];
  clock.setTimeout(() => fired.push(['x', clock.now()]), 10);
  clock.setTimeout(() => fired.push(['y', clock.now()]), 10);
  clock.setTimeout(() => fired.push(['z', clock.now()]), 20);
  clock.fireNext(200);
  assert.deepEqual(fired, [['x', 310]], '同刻先登记的先触发');
  clock.tick(0);
  assert.deepEqual(fired, [['x', 310], ['y', 310], ['z', 310]], '已经过期的统一在当前时刻触发，不会把时间拨回它们的刻度');
  assert.equal(clock.now(), 310);
});

test('定时器以零间隔自我重排时，拨表报错而不是死循环', async () => {
  const clock = createFakeClock({ maxFires: 50 });
  const forever = () => { clock.setTimeout(forever, 0); };
  clock.setTimeout(forever, 0);
  assert.throws(() => clock.tick(1), /自我重排/);

  const other = createFakeClock({ maxFires: 50 });
  const loop = () => { other.setTimeout(loop, 0); };
  other.setTimeout(loop, 0);
  await assert.rejects(other.advance(1), /自我重排/);
});

test('测试里不再手写计时器轮：要「到点触发」的假钟，一律用 support/fake-clock.mjs', async () => {
  // 手写计时器轮的特征：登记定时器时拿「当前时间变量 + 延迟」算到点时刻，如 { at: now + ms, fn }。
  // 这是启发式的：抓得住最常见的写法（属性名 at/due），换个属性名就绕得过去——它拦的是照抄，不是蓄意。
  const TIMER_WHEEL = /\b(?:at|due)\s*:\s*[A-Za-z_$][\w$]*\s*\+/;
  for (const [key, base] of [['at', 't'], ['at', 'nowMs'], ['due', 'clock']]) {
    assert.match(`{ ${key}: ${base} + ms, fn }`, TIMER_WHEEL, `特征码要认得 ${key}: ${base} + …`);
  }
  assert.doesNotMatch('{ at: 1000, ms: 3000 }', TIMER_WHEEL, '登记表里的数据不算计时器');

  const canonical = join(ROOT, '__tests__', 'support', 'fake-clock.mjs');
  const offenders = [];
  for (const path of await listSources(join(ROOT, '__tests__'))) {
    if (path === canonical) continue;
    if (TIMER_WHEEL.test(stripComments(await readFile(path, 'utf8')))) offenders.push(relative(ROOT, path));
  }
  assert.deepEqual(offenders, [], '这些测试自己造了计时器轮：改用 createFakeClock()（tick / advance / fireNext / sleep），不要再并存一份');
});
