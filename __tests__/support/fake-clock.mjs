// 假钟：把 now / setTimeout / clearTimeout / sleep 变成手动拨表，测试不必真等，也不会因为调度抖动随机失败。
// 能力模块的计时都是注入的，这是它们共用的测试替身（本目录不在 `node --test` 的匹配范围内，只被 import）。
//
//   tick(ms)      同步拨表：按到点先后触发，同一时刻按登记先后；触发过程中新排的、落在窗口内的也照跑。
//   advance(ms)   同 tick，但每触发一个定时器、以及拨完之后都排空事件循环，被测代码里的 await 链因此跑得完——
//                 断言前不用再手写 flush。要「还没结算」的断言就用 tick，别用 advance。
//   fireNext(lateBy)  只触发最早的一只，并让时间多走 lateBy（模拟后台标签页/高负载下的计时器节流）；没有则返回 false。
//   sleep(ms)     返回在对应时刻被 tick/advance 放行的 Promise。
//   pending()     还没触发、也没被取消的定时器个数。
//
// 不适用的两种替身，别往这里并：driver.test 的「睡多久时间就走多久并记账」的虚拟钟（测的是驱动层的记账），
// 以及只收集回调、不关心时间的 `timers.push(fn)` 小桩。

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

/** @param {{start?:number, maxFires?:number}} [options] maxFires：一次 tick/advance 最多触发几只，超了当作定时器在零间隔自我重排。 */
export function createFakeClock({ start = 0, maxFires = 100_000 } = {}) {
  let at = start;
  let seq = 0;
  const timers = new Map();

  // 取走 target 之前最早到点的一只（同一时刻按登记先后），时间拨到它的刻度；没有则 null。
  const takeDue = (target) => {
    let next = null;
    for (const [id, timer] of timers) {
      if (timer.due <= target && (!next || timer.due < next.timer.due)) next = { id, timer };
    }
    if (!next) return null;
    timers.delete(next.id);
    at = Math.max(at, next.timer.due);
    return next.timer;
  };
  const runaway = () => new Error(`假钟：一次拨表触发了超过 ${maxFires} 个定时器，多半是定时器在自我重排且间隔为 0`);

  const clock = {
    now: () => at,
    setTimeout(fn, ms) {
      seq += 1;
      timers.set(seq, { due: at + Math.max(0, Number(ms) || 0), fn });
      return seq;
    },
    clearTimeout(id) { timers.delete(id); },
    sleep: (ms) => new Promise((resolve) => { clock.setTimeout(resolve, ms); }),
    pending: () => timers.size,
    tick(ms) {
      const target = at + Math.max(0, Number(ms) || 0);
      for (let fired = 0, timer; (timer = takeDue(target)); fired += 1) {
        if (fired >= maxFires) throw runaway();
        timer.fn();
      }
      at = target;
    },
    async advance(ms) {
      const target = at + Math.max(0, Number(ms) || 0);
      for (let fired = 0, timer; (timer = takeDue(target)); fired += 1) {
        if (fired >= maxFires) throw runaway();
        timer.fn();
        await flush();
      }
      at = target;
      await flush();
    },
    fireNext(lateBy = 0) {
      let next = null;
      for (const [id, timer] of timers) {
        if (!next || timer.due < next.timer.due) next = { id, timer };
      }
      if (!next) return false;
      timers.delete(next.id);
      at = Math.max(at, next.timer.due + Math.max(0, Number(lateBy) || 0));
      next.timer.fn();
      return true;
    },
  };
  return clock;
}
