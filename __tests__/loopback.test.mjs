import test from 'node:test';
import assert from 'node:assert/strict';
import { isLoopbackHost } from '../lib/node/loopback.mjs';
import { FOREIGN_HOSTS, LOOPBACK_HOSTS } from './support/loopback-hosts.mjs';

test('isLoopbackHost 只认回环名，前缀/后缀花样一律拒；端口有无、大小写不论', () => {
  for (const host of LOOPBACK_HOSTS) assert.equal(isLoopbackHost(host), true, host);
  for (const host of [...FOREIGN_HOSTS, undefined, '']) assert.equal(isLoopbackHost(host), false, String(host));
});
