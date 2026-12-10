// sse.mjs — 本机服务对浏览器说 Server-Sent Events 的写法：响应头与消息帧只在这里。
// 值一律 JSON.stringify（JSON 里没有裸换行），所以一条消息永远是「一行 data + 空行」，不会被值截断。
// 谁订阅、怎么摘掉断线的连接、要不要心跳，是各端点自己的事：热重载（serve-watch）、真机投屏（device-mirror）、真机日志（device-logs）。

/** 开一条事件流：200 + 事件流的响应头；extraHeaders 给个别端点的额外要求（如让反代不要缓冲）。 */
export function openEventStream(res, extraHeaders = {}) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    ...extraHeaders,
  });
}

/** 一条消息帧：带事件名是命名事件（浏览器里 addEventListener(名字)），不带就是默认的 message。 */
export function sseFrame(value, event = '') {
  return `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(value)}\n\n`;
}

/** 注释帧（以冒号开头，浏览器不触发任何事件）：心跳用，免得反代或浏览器掐掉长时间不出声的连接。 */
export function sseComment(text) {
  return `: ${text}\n\n`;
}
