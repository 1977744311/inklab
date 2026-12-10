// Host 头样本：lib/node/loopback.mjs 的 isLoopbackHost 的真值表。
// 服务里有三处要判断 Host 头——serve 的入口校验、真机 HTTP 面（device-http）、真机 IMU 实时通道的 upgrade——
// 它们必须给出同一个答案，各自的测试都从这里取样本，谁偏离了谁红。

/** 本机的写法：回环名，端口有无或大小写不论。 */
export const LOOPBACK_HOSTS = ['127.0.0.1:8788', 'localhost:8788', 'LOCALHOST:1', 'LocalHost:8788', '127.0.0.1', 'localhost'];

/** 不是本机：别的域名，以及前缀/后缀/端口花样。 */
export const FOREIGN_HOSTS = [
  'evil.example', 'evil.example:8788', '127.0.0.1.evil.example:8788', 'localhost.evil.example',
  'evil.example/127.0.0.1:8788', '127.0.0.1:abc', '127.0.0.1:', '127.0.0.2:8788', '127x0x0x1:8788', '0.0.0.0:8788', '[::1]:8788',
  'xlocalhost:8788', 'localhostx:8788', 'x127.0.0.1:8788',
];
