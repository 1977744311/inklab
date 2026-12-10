// hash.mjs — 单次摘要（十六进制）。引擎文件校验、真机截图登记、AIX 包身份、锁目录名、浏览器存储命名空间……
// 用的都是这两个。其中有的摘要是跨进程、跨版本的约定（磁盘上的目录名、浏览器里的存储前缀、报告里的字段），
// 所以算法与编码只在这里写一份。边读边喂的增量哈希不在此列（project-source.mjs 的快照指纹）。

import { createHash } from 'node:crypto';

/** data：字符串（按 UTF-8）或字节。 */
export const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
export const md5Hex = (data) => createHash('md5').update(data).digest('hex');
