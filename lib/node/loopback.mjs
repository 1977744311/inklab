// 本机回环：服务只绑 127.0.0.1，只给本机浏览器（和经 adb reverse 连回来的眼镜）用。
// 「Host 头是不是回环名」的判断只在这里；ESLint 禁止别处再手写一份（eslint.config.mjs）。
// 那条规则只拦含 `localhost` 的正则字面量：字符串比较、`new RegExp` 拼出来的写法它看不见，靠评审。

/**
 * Host 头必须是回环名。挡的是 DNS 重绑定：恶意网站把自己的域名解析到 127.0.0.1 之后，
 * 它的页面就能「同源」读到本服务的任何响应（工程源码、LLM 密钥都在里面）。
 * 端口不核对——SSH 转发、容器端口映射之后端口会变，换不了域名；默认端口上浏览器发的 Host 也不带端口。
 */
export function isLoopbackHost(host) {
  return /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host || '');
}
