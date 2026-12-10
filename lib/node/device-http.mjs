// device-http.mjs — /api/device/* 的 HTTP 面：本机同源与 DNS 重绑定校验、会话令牌、路由表、请求体上限，
// 以及真机录像的上传收件（限长、限时）。会话本身在 device-service.mjs；这里只把请求翻译成对服务的调用，
// 服务抛的错带着 statusCode（见 requestError），原样当响应码。录像的类型表、大小上限和 requestError 与 saveRecording 共源
// （都在 device-service.mjs），所以这里单向依赖它，不反过来。

import { readFile } from 'node:fs/promises';
import { MAX_DEVICE_RECORDING_BYTES, recordingType, requestError } from './device-service.mjs';
import { isLoopbackHost } from './loopback.mjs';

function readRecordingBody(req, { maxBytes, timeoutMs }) {
  const length = req.headers['content-length'];
  if (length !== undefined && !/^\d+$/.test(length)) throw requestError('无效 Content-Length');
  if (length !== undefined && Number(length) > maxBytes) throw requestError('录像超过上传大小上限', 413);
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let bytes = 0;
    const clean = () => {
      clearTimeout(timer);
      req.off('data', data); req.off('end', end); req.off('error', error); req.off('aborted', aborted);
    };
    const fail = (err) => { clean(); req.pause(); reject(err); };
    const data = (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) { fail(requestError('录像超过上传大小上限', 413)); return; }
      chunks.push(chunk);
    };
    const end = () => {
      if (!bytes || (length !== undefined && Number(length) !== bytes)) {
        fail(requestError('录像为空或传输长度不完整')); return;
      }
      clean(); resolveBody(Buffer.concat(chunks, bytes));
    };
    const error = (err) => fail(err);
    const aborted = () => fail(requestError('录像上传中断'));
    const timer = setTimeout(() => fail(requestError('录像上传超时', 408)), timeoutMs);
    req.on('data', data); req.once('end', end); req.once('error', error); req.once('aborted', aborted);
  });
}

export function createDeviceHandler(service, { recordingMaxBytes = MAX_DEVICE_RECORDING_BYTES, recordingTimeoutMs = 30000 } = {}) {
  const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  return async function handle(req, res, url) {
    if (!url.pathname.startsWith('/api/device/')) return false;
    try {
      // Block cross-origin requests and DNS rebinding before touching ADB or logs.
      const expected = `http://${req.headers.host}`;
      if (!isLoopbackHost(req.headers.host)
        || (req.headers.origin && req.headers.origin !== expected)
        || req.headers['sec-fetch-site'] === 'cross-site') {
        json(res, 403, { error: 'InkLab 真机接口只允许本机同源调用' }); return true;
      }
      const route = url.pathname.slice('/api/device/'.length);
      if (req.method === 'GET' && route === 'status') { json(res, 200, await service.status()); return true; }
      if (req.method === 'GET' && route.startsWith('logs/events/')) {
        if (route.slice('logs/events/'.length) !== service.token) { json(res, 403, { error: '真机 session token 无效，请刷新页面' }); return true; }
        service.logs.subscribe(res); return true;
      }
      if (req.headers['x-inklab-device-token'] !== service.token && !route.startsWith('artifact/') && !route.startsWith('mirror/events/')) {
        json(res, 403, { error: '真机 session token 无效，请刷新页面' }); return true;
      }
      if (req.method === 'GET' && route === 'scenarios') { json(res, 200, await service.scenarios()); return true; }
      if (req.method === 'GET' && route === 'mirror/status') { json(res, 200, service.mirror.snapshot()); return true; }
      if (req.method === 'GET' && route === 'agents') { json(res, 200, await service.agents()); return true; }
      if (req.method === 'GET' && route === 'imu') { json(res, 200, await service.imu.status()); return true; }
      if (req.method === 'GET' && route.startsWith('mirror/events/')) { service.mirror.subscribe(route.slice('mirror/events/'.length), res); return true; }
      if (req.method === 'GET' && route.startsWith('run/')) { json(res, 200, service.run(route.slice(4))); return true; }
      if (req.method === 'GET' && route.startsWith('artifact/')) {
        const artifact = service.artifacts.get(route.slice(9));
        if (!artifact) { json(res, 404, { error: '没有这份素材' }); return true; }
        res.writeHead(200, { 'content-type': artifact.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
          ...(artifact.filename ? { 'content-disposition': `inline; filename="${artifact.filename}"` } : {}) });
        res.end(await readFile(artifact.path)); return true;
      }
      if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return true; }
      if (route === 'recording') {
        const type = recordingType(req.headers['content-type']);
        const data = await readRecordingBody(req, { maxBytes: Math.min(recordingMaxBytes, MAX_DEVICE_RECORDING_BYTES), timeoutMs: recordingTimeoutMs });
        json(res, 201, await service.saveRecording(data, type)); return true;
      }
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new Error('需要 application/json');
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 256 * 1024) throw new Error('请求过大');
        chunks.push(chunk);
      }
      const args = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      let result;
      if (route === 'enable') result = await service.enable();
      else if (route === 'select') result = await service.select(args.serial);
      else if (route === 'acquire') result = await service.acquire();
      else if (route === 'release') result = await service.release();
      else if (route === 'command') result = await service.manual({ command: args.command, value: args.value, waitMs: args.waitMs, holdMs: args.holdMs });
      else if (route === 'push') result = await service.push({ page: args.page });
      else if (route === 'open') result = await service.open({ page: args.page, agentId: args.agentId });
      else if (route === 'exit') result = await service.exit();
      else if (route === 'auto-push') result = service.setAutoPush(args.enabled);
      else if (route === 'imu/mode') result = await service.imu.setMode(args);
      else if (route === 'imu/listen') result = await service.imu.listen();
      else if (route === 'imu/save') result = await service.imu.save(args);
      else if (route === 'imu/mark') result = service.imu.mark(args.label);
      else if (route === 'imu/clear') result = service.imu.clear();
      else if (route === 'imu/live') result = await service.imu.live(args);
      else if (route === 'capture') result = await service.screenshot(args.name, { ocr: args.ocr === true });
      else if (route === 'run') result = await service.startRun(args.id);
      else if (route === 'stop') result = service.cancel();
      else if (route === 'mirror/start') result = await service.mirror.start({ keepAwake: args.keepAwake !== false });
      else if (route === 'mirror/stop') result = await service.mirror.stop();
      else { json(res, 404, { error: 'unknown route' }); return true; }
      json(res, 200, result);
    } catch (err) {
      // Do not keep accepting a slow/oversized upload after its early rejection.
      if (req.method === 'POST' && url.pathname === '/api/device/recording' && !req.complete) {
        res.setHeader('connection', 'close');
      }
      if (!res.destroyed) json(res, err.statusCode || 400, { error: err.message || String(err) });
    }
    return true;
  };
}
