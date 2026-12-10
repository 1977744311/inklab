// reply.mjs：服务回复浏览器的写法——一次性的文本 / JSON 回复、入口校验的 403，以及事件流的响应头与消息帧的字节。
// 各端点的路由、状态码与响应体各在自己的测试里钉（serve-security、serve-manifest、device-http、serve-watch……），
// 这里只钉共用的写法本身。
import test from 'node:test';
import assert from 'node:assert/strict';
import { deny, openEventStream, sendJson, sendText, sseComment, sseFrame } from '../lib/node/reply.mjs';

/** 记下 writeHead / end 的假响应。 */
function fakeResponse() {
  const res = { heads: [], bodies: [] };
  res.writeHead = (status, headers) => { res.heads.push({ status, headers }); };
  res.end = (body) => { res.bodies.push(body); };
  return res;
}

test('文本回复：状态码、纯文本头；额外的头排在 content-type 之后', () => {
  const res = fakeResponse();
  sendText(res, 'not found', 404);
  sendText(res, 'LLM 未配置', 503, { 'access-control-allow-origin': 'http://127.0.0.1:1', vary: 'origin' });
  assert.deepEqual(res.heads[0], { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  assert.deepEqual(Object.keys(res.heads[1].headers), ['content-type', 'access-control-allow-origin', 'vary']);
  assert.equal(res.heads[1].status, 503);
  assert.deepEqual(res.bodies, ['not found', 'LLM 未配置']);
});

test('JSON 回复：缺省 200，给了状态码就用它；一律不缓存；值按 JSON 序列化', () => {
  const res = fakeResponse();
  sendJson(res, { ok: true, list: [1, 'x'] });
  sendJson(res, { error: '没有这份素材' }, 404);
  sendJson(res, null, 201);
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
  assert.deepEqual(res.heads, [{ status: 200, headers }, { status: 404, headers }, { status: 201, headers }]);
  assert.deepEqual(res.bodies, ['{"ok":true,"list":[1,"x"]}', '{"error":"没有这份素材"}', 'null']);
});

test('入口校验不通过：403，响应体只有 forbidden: 加校验名', () => {
  const res = fakeResponse();
  deny(res, 'cross-site');
  assert.deepEqual(res.heads, [{ status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } }]);
  assert.deepEqual(res.bodies, ['forbidden: cross-site']);
});

test('响应头：200 + 事件流头；额外的头排在后面', () => {
  const heads = [];
  const res = { writeHead: (status, headers) => heads.push({ status, headers }) };
  openEventStream(res);
  openEventStream(res, { 'x-accel-buffering': 'no' });
  assert.deepEqual(heads[0], {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' },
  });
  assert.deepEqual(Object.keys(heads[1].headers), ['content-type', 'cache-control', 'connection', 'x-accel-buffering']);
  assert.equal(heads[1].headers['x-accel-buffering'], 'no');
});

test('消息帧：命名事件与默认 message；值里的换行被 JSON 转义，不会截断一帧', () => {
  assert.equal(sseFrame({ a: 1 }, 'hello'), 'event: hello\ndata: {"a":1}\n\n');
  assert.equal(sseFrame({ a: 1 }), 'data: {"a":1}\n\n');
  assert.equal(sseFrame('x\ny'), 'data: "x\\ny"\n\n');
  assert.equal(sseFrame(null, 'gone'), 'event: gone\ndata: null\n\n');
  const frame = sseFrame({ text: 'a\n\nb' }, 'e');
  assert.equal(frame.split('\n\n').length, 2, '帧里只有结尾一个空行');
});

test('注释帧：冒号开头、不带 data，浏览器不会当成消息', () => {
  assert.equal(sseComment('keepalive'), ': keepalive\n\n');
});
