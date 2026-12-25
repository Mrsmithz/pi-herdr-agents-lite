import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { identify, observe } from '../src/identity.ts';

test('observes the matching child until it exits', { skip: process.platform !== 'linux', timeout: 5_000 }, async () => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const exit = once(child, 'exit');
  let identity: ReturnType<typeof identify>;
  try {
    assert.ok(child.pid);
    identity = identify(child.pid);
    assert.equal(identity.pid, child.pid);
    assert.match(identity.start, /^[0-9]+$/);
    assert.equal(observe(identity), 'alive');
    assert.equal(observe({ ...identity, start: String(BigInt(identity.start) + 1n) }), 'uncertain');
  } finally {
    child.stdin.end();
    await exit;
  }
  assert.equal(observe(identity), 'exited');
  assert.throws(() => identify(identity.pid));
});

test('rejects malformed identities', () => {
  for (const pid of [0, -1, 1.5, NaN, Infinity, 2 ** 32 + process.pid]) {
    assert.throws(() => identify(pid), RangeError);
    assert.equal(observe({ pid, start: '0' }), 'uncertain');
  }
  assert.equal(observe({ pid: process.pid, start: 'not ticks' }), 'uncertain');
});
