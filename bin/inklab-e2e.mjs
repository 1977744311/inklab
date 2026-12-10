#!/usr/bin/env node
// inklab-e2e — 命令行入口：实现在 lib/node/e2e.mjs，用法文本在 lib/node/cli-meta.mjs。
import { handleMeta } from '../lib/node/cli-meta.mjs';
import { main } from '../lib/node/e2e.mjs';

const argv = process.argv.slice(2);
if (!handleMeta('inklab-e2e', argv)) await main(argv);
