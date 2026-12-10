// 测试替身：形状与 lib/node/device-logs.mjs 的 createDeviceLogs() 一致，但什么都不读。
// 真实实现多一个方法时，这里要同步，否则用它的测试会在调用处才暴露。

/** 不读日志的占位。 */
export function nullDeviceLogs() {
  return { start() {}, stop() {}, running: () => false, state: () => ({ serial: '', running: false, down: null, drops: [] }),
    since: () => [], mark: () => 0, recent: () => [], onImu: () => () => {},
    subscribe(res) { res.writeHead(204); res.end(); }, close() {} };
}

