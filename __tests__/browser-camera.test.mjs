import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createComputerCameraTakePhoto, requestComputerCameraPermission,
} from '../lib/browser-camera.mjs';

test('电脑摄像头授权：明确调用才申请权限，成功后不取图并立即停轨', async () => {
  let requested = null;
  let stopped = 0;
  const track = { stop: () => { stopped += 1; } };
  const mediaDevices = {
    getUserMedia(constraints) {
      requested = constraints;
      return Promise.resolve({
        getVideoTracks: () => [track],
        getTracks: () => [track],
      });
    },
  };

  assert.equal(requested, null);
  const result = await requestComputerCameraPermission({ mediaDevices });
  assert.deepEqual(requested, { video: true, audio: false });
  assert.deepEqual(result, { videoTracks: 1 });
  assert.equal(stopped, 1);
});

test('电脑摄像头：应用调用时才 getUserMedia，返回 Ink takePhoto 字节形状并立即停轨', async () => {
  let requested = null;
  let stopped = 0;
  const track = { stop: () => { stopped += 1; } };
  const stream = {
    getVideoTracks: () => [track],
    getTracks: () => [track],
  };
  class FakeImageCapture {
    constructor(got) { assert.equal(got, track); }
    async takePhoto() { return new Blob([new Uint8Array([7, 8, 9])], { type: 'image/png' }); }
  }
  const takePhoto = createComputerCameraTakePhoto({
    mediaDevices: {
      getUserMedia(constraints) { requested = constraints; return Promise.resolve(stream); },
    },
    ImageCaptureCtor: FakeImageCapture,
    documentRef: null,
  });

  assert.equal(requested, null, '创建适配器和切换模式都不应提前请求摄像头');
  const result = await takePhoto({ quality: 'high' });
  assert.deepEqual(requested, { video: true, audio: false });
  assert.deepEqual([...result.data], [7, 8, 9]);
  assert.equal(result.mimeType, 'image/png');
  assert.equal(stopped, 1, '拍完立即停轨，不能让电脑摄像头指示灯常亮');
});

test('电脑摄像头：浏览器无 mediaDevices 时给清晰的不支持错误', async () => {
  const takePhoto = createComputerCameraTakePhoto({ mediaDevices: null, documentRef: null });
  await assert.rejects(takePhoto(), (err) => (
    err && err.name === 'NotSupportedError' && /mediaDevices/.test(err.message)
  ));
});

test('电脑摄像头：没有 ImageCapture 时退到 video + canvas 采帧', async () => {
  let drawn = false;
  let stopped = false;
  const track = {
    stop: () => { stopped = true; },
    getSettings: () => ({ width: 320, height: 240 }),
  };
  const video = {
    videoWidth: 320, videoHeight: 240, srcObject: null,
    pause: () => {},
  };
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({ drawImage: () => { drawn = true; } }),
    toBlob: (done, type) => done(new Blob([new Uint8Array([4, 5])], { type })),
  };
  const documentRef = {
    createElement: (tag) => (tag === 'video' ? video : canvas),
  };
  const takePhoto = createComputerCameraTakePhoto({
    mediaDevices: {
      getUserMedia: async () => ({
        getVideoTracks: () => [track],
        getTracks: () => [track],
      }),
    },
    ImageCaptureCtor: null,
    documentRef,
  });

  const result = await takePhoto({ quality: 'medium' });
  assert.equal(drawn, true);
  assert.equal(canvas.width, 320);
  assert.equal(canvas.height, 240);
  assert.deepEqual([...result.data], [4, 5]);
  assert.equal(result.mimeType, 'image/jpeg');
  assert.equal(stopped, true);
  assert.equal(video.srcObject, null, '采帧后解除 video 对流的引用');
});

// ── 两个入口共用的取流前奏：怎么发起、哪些情况抛什么 ─────────────────────────────

const ENTRIES = {
  授权: (mediaDevices) => requestComputerCameraPermission({ mediaDevices }),
  拍照: (mediaDevices) => createComputerCameraTakePhoto({ mediaDevices, documentRef: null })(),
};

test('电脑摄像头：两个入口在被调用的同一个同步片段里就发起 getUserMedia——浏览器按用户交互调用栈判权限，中间不许夹 await', () => {
  for (const [entry, run] of Object.entries(ENTRIES)) {
    let calls = 0;
    const result = run({ getUserMedia() { calls += 1; return new Promise(() => {}); } });
    assert.equal(calls, 1, `${entry}：函数一返回 getUserMedia 就该已经被调用，而不是等到某个 await 之后`);
    result.catch(() => {}); // 取流永不结算：只关心发起的时机
  }
});

test('电脑摄像头：浏览器不支持取流时两个入口都抛 NotSupportedError', async () => {
  for (const [entry, run] of Object.entries(ENTRIES)) {
    for (const mediaDevices of [null, {}]) {
      await assert.rejects(run(mediaDevices), (err) => (
        err?.name === 'NotSupportedError' && /getUserMedia/.test(err.message)
      ), `${entry}：${JSON.stringify(mediaDevices)}`);
    }
  }
});

test('电脑摄像头：电脑上没有视频轨道时两个入口都抛 NotFoundError，已经取到的流照样停掉', async () => {
  for (const [entry, run] of Object.entries(ENTRIES)) {
    let stopped = 0;
    const track = { stop: () => { stopped += 1; } };
    const stream = { getVideoTracks: () => [], getTracks: () => [track] };
    await assert.rejects(run({ getUserMedia: async () => stream }), (err) => (
      err?.name === 'NotFoundError' && /视频轨道/.test(err.message)
    ), entry);
    assert.equal(stopped, 1, `${entry}：空轨道的流也要收尾，别让权限灯亮着`);

    for (const broken of [{}, null]) { // 残缺的流（没有 getVideoTracks）同样算没有视频轨道，不是 TypeError
      await assert.rejects(run({ getUserMedia: async () => broken }), (err) => err?.name === 'NotFoundError', `${entry}：${JSON.stringify(broken)}`);
    }
  }
});

test('电脑摄像头：取流被拒（权限、占用）时原样抛给调用方，不吞也不改写', async () => {
  for (const [entry, run] of Object.entries(ENTRIES)) {
    const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    await assert.rejects(run({ getUserMedia: () => Promise.reject(denied) }), (err) => err === denied, entry);
  }
});

test('电脑摄像头授权：回报取到的视频轨道个数，并把每条轨道都停掉', async () => {
  let stopped = 0;
  const tracks = [{ stop: () => { stopped += 1; } }, { stop: () => { stopped += 1; } }];
  const result = await requestComputerCameraPermission({
    mediaDevices: { getUserMedia: async () => ({ getVideoTracks: () => tracks, getTracks: () => tracks }) },
  });
  assert.deepEqual(result, { videoTracks: 2 });
  assert.equal(stopped, 2);
});
