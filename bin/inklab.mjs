#!/usr/bin/env node
// inklab — 命令行入口：实现在 lib/node/serve.mjs，用法文本在 lib/node/cli-meta.mjs。
import { handleMeta } from '../lib/node/cli-meta.mjs';
import { main } from '../lib/node/serve.mjs';

const argv = process.argv.slice(2);
if (!handleMeta('inklab', argv)) await main(argv);
