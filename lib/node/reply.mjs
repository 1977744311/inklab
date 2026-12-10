// reply.mjs — 本机服务回复浏览器的写法：一次性的文本 / JSON 回复、入口校验的 403，以及事件流（SSE）的响应头与消息帧，只在这里。
// 状态码、content-type、缓存头是页面和脚本读得到的契约，各端点不再各写一份。
// 要自己带类型的回复不走这里：文件按扩展名定类型（serve-static）、LLM 转发透传上游的响应头（serve-llm）、真机素材按登记的类型（device-http）。

/** 一次性的纯文本回复（错误原因、404）。extraHeaders 排在 content-type 之后，给个别端点的额外要求（如 LLM 转发的 CORS 头）。 */
export function sendText(res, text, status, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders });
  res.end(text);
}

/** 一次性的 JSON 回复，不缓存。 */
export function sendJson(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

/** 入口校验不通过：403，原因写进响应体（只放校验名，不放内部细节）。 */
export function deny(res, why) {
  sendText(res, `forbidden: ${why}`, 403);
}

// 事件流：值一律 JSON.stringify（JSON 里没有裸换行），所以一条消息永远是「一行 data + 空行」，不会被值截断。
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
