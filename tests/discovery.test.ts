import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { getPackageDir } from '@earendil-works/pi-coding-agent';

test('pi -e exposes search without declaring every agent tool or overriding exclusions', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'lite-probe-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const probe = join(cwd, 'probe.mjs');
  writeFileSync(probe, `export default pi => pi.on('session_start', () => {
    const active = pi.getActiveTools();
    const registered = pi.getAllTools().filter(t => t.name.startsWith('agent_'));
    if (registered.length !== 8 || registered.some(t => active.includes(t.name))) process.exit(2);
    process.exit(active.includes('tool_search') === (process.env.EXPECT_SEARCH === 'yes') ? 0 : 3);
  });`);
  for (const excluded of [false, true]) {
    const result = spawnSync(process.execPath, [join(getPackageDir(), 'dist/cli.js'), '--mode', 'rpc', '--offline', '--no-session',
      '-e', resolve(process.env.LITE_TEST_PACKAGE ?? 'src/extension.ts'), '-e', probe,
      ...(excluded ? ['--exclude-tools', 'tool_search'] : [])], {
      cwd, encoding: 'utf8', timeout: 15_000,
      env: { HOME: cwd, PATH: process.env.PATH, PI_CODING_AGENT_DIR: join(cwd, 'pi'), EXPECT_SEARCH: excluded ? 'no' : 'yes' },
    });
    assert.equal(result.status, 0, `${result.stderr} ${result.error ?? ''}`);
  }
});
