// sse.mjs：事件流的响应头与消息帧的字节。三个端点（热重载、真机投屏、真机日志）的订阅行为
// 各在自己的测试里钉，这里只钉共用的写法本身。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openEventStream, sseComment, sseFrame } from '../lib/node/sse.mjs';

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
