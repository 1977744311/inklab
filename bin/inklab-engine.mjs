#!/usr/bin/env node
// inklab-engine — 命令行入口：实现在 lib/node/fetch-engine.mjs，用法文本在 lib/node/cli-meta.mjs。
import { handleMeta } from '../lib/node/cli-meta.mjs';
import { main } from '../lib/node/fetch-engine.mjs';

const argv = process.argv.slice(2);
if (!handleMeta('inklab-engine', argv)) main(argv).catch((err) => { console.error('[inklab]', err.message); process.exit(1); });
