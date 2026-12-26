import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { leasedCommand, reserveShell, shellReleased } from '../src/shell-lease.ts';

test('an inherited shell lease prevents reuse until exit and rejects late starts', { timeout: 5000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "lite's lease-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = reserveShell(join(dir, 'test'));
  const child = spawn('/bin/bash', ['-c', leasedCommand(path, 'exec /bin/bash -c \'echo ready; read -r line\'')]);
  const exit = once(child, 'exit');
  try {
    assert.equal(String(await Promise.race([once(child.stdout, 'data'), exit])), 'ready\n');
    assert.equal(shellReleased(path), false);
  } finally {
    child.stdin.end('done\n');
    await exit;
  }
  assert.equal(shellReleased(path), true);
  assert.equal(spawnSync('/bin/bash', ['-c', leasedCommand(path, 'exit 0')]).status, 125);
  assert.equal(shellReleased(path), true);
});

test('missing or replaced leases are not proof of shell exit', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lite-lease-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'test.shell');
  assert.equal(shellReleased(path), false);
  writeFileSync(path, '');
  assert.equal(spawnSync('/bin/bash', ['-c', leasedCommand(path, 'exit 0')]).status, 125);
  assert.equal(shellReleased(path), false);
});
