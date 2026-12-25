// Throwaway Legacy Herdr 0.9.5 integration probe. Run only via pnpm test.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { admitNotification, alive, birth, load, root, save } from './fixture.ts';

const repo = `${root}/repo`;
const work = `${root}/work`;
assert.match(root, /^\/(private\/)?tmp\/lite\.[a-zA-Z0-9]+$/);
assert.equal(process.env.HERDR_SOCKET_PATH, `${root}/herdr.sock`);
assert.equal(process.env.HOME, `${root}/home`);
const exec = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 7000 }).trim();
const git = (cwd: string, ...args: string[]) => exec('git', '-C', cwd, ...args);
const herdr = (...args: string[]) => JSON.parse(exec('herdr', ...args)).result;
const exists = (key: string) => existsSync(`${root}/${key}.json`);
async function until(condition: () => boolean, reason: string) {
  for (let i = 0; i < 150; i++) {
    if (condition()) return;
    await delay(40);
  }
  throw Error(`Timeout: ${reason}`);
}
const rows: object[] = [];
function scenario(expected: string, check: (trace: object) => Promise<void>) {
  test(expected, async () => {
    const row = { expected, observed: {}, status: 'fail' };
    rows.push(row);
    await check(row.observed);
    row.status = 'pass';
  });
}
let server: ChildProcess;
let parent: { pane_id: string; tab_id: string; workspace_id: string };
const panes = () => herdr('pane', 'list', '--workspace', parent.workspace_id).panes;
function assertFocus() {
  assert.equal(herdr('workspace', 'get', parent.workspace_id).workspace.focused, true);
  assert.equal(panes().find(p => p.focused)?.pane_id, parent.pane_id);
}
function agentsTab() {
  return herdr('tab', 'create', '--workspace', parent.workspace_id, '--label', 'Agents', '--cwd', repo, '--no-focus').root_pane;
}

before(async () => {
  assert.equal(process.version, 'v24.19.0');
  assert.equal(exec('herdr', '--version'), 'herdr 0.9.5');
  const { protocol, schema_version } = JSON.parse(exec('herdr', 'api', 'schema', '--json'));
  assert.deepEqual([protocol, schema_version], [22, 1]);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(`${repo}/file`, 'committed');
  git(repo, 'add', 'file');
  git(repo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  writeFileSync(`${repo}/file`, 'parent-only');
  server = spawn('herdr', ['server'], { cwd: repo, stdio: 'ignore' });
  await until(() => existsSync(process.env.HERDR_SOCKET_PATH!), 'private server socket');
  assert.deepEqual(herdr('workspace', 'list').workspaces, []);
  parent = herdr('workspace', 'create', '--label', 'Development', '--cwd', repo, '--focus').root_pane;
  assertFocus();
});
after(async () => {
  const out = process.env.OUTPUT!;
  writeFileSync(`${out}/environment.json`, JSON.stringify({ platform: process.platform, arch: process.arch,
    kernel: release(), node: process.version, herdr: exec('herdr', '--version'), git: exec('git', '--version'),
    revision: process.env.REVISION }, null, 2) + '\n');
  writeFileSync(`${out}/results.json`, JSON.stringify(rows, null, 2) + '\n');
  if (server?.exitCode === null && server.signalCode === null) {
    server.kill('SIGTERM');
    await until(() => server.exitCode !== null || server.signalCode !== null, 'server exit');
  }
});

// A launch receipt is not a process identity. Match it to the foreground of this exact pane.
function owned(ready: { pid: number; start: string; pane: string; id: string }) {
  const info = herdr('pane', 'process-info', '--pane', ready.pane).process_info;
  return birth(ready.pid) === ready.start && info.foreground_processes.some(p => p.pid === ready.pid && p.argv.includes(ready.id));
}
async function launch(pane, previous?: string, owner = process.pid) {
  const id = randomUUID();
  const assignment = previous ? load(previous).assignment : id;
  if (previous) {
    const prior = load(`${previous}-ready`);
    if (alive(prior.pid) || load(`${assignment}-latest`) !== previous ||
        !['interrupted', 'blocked', 'completed'].includes(load(`${previous}-result`).outcome) ||
        load(`${previous}-checkpoint`).assignment !== assignment || load(previous).cwd !== pane.cwd) throw Error('unsafe resume');
  }
  save(id, { assignment, id, previous, pane: pane.pane_id, cwd: pane.cwd, owner, ownerStart: birth(owner) });
  save(`${assignment}-latest`, id);
  // No task content in the shell command. All interpolated values are generated fixture paths/UUIDs.
  exec('herdr', 'pane', 'run', pane.pane_id, `node ${root}/child.ts ${id}`);
  // Intentionally ignore dispatch output. Recover using only previously persisted identity.
  await until(() => exists(`${id}-ready`), 'startup receipt');
  const ready = load(`${id}-ready`);
  assert.equal(ready.id, id);
  assert.equal(ready.pane, pane.pane_id);
  assert.ok(owned(ready));
  return ready;
}
function reconcile(id: string) {
  if (!exists(`${id}-ready`)) return 'uncertain';
  const ready = load(`${id}-ready`);
  if (ready.id !== id || ready.pane !== load(id).pane) return 'uncertain';
  try {
    if (alive(ready.pid)) {
      if (!owned(ready)) return 'uncertain';
      return exists(`${id}-command`) ? 'stopping' : 'running';
    }
  } catch { return 'uncertain'; }
  if (!exists(`${id}-result`)) return 'failed';
  const result = load(`${id}-result`);
  return result.id === id ? result.outcome : 'uncertain';
}
async function finish(ready, action: string) {
  if (!owned(ready)) throw Error('identity mismatch');
  save(`${ready.id}-command`, action);
  if (action === 'completed') {
    await until(() => exists(`${ready.id}-result`), 'report before exit');
    assert.notEqual(reconcile(ready.id), 'completed');
    save(`${ready.id}-release`, true);
  }
  await until(() => !alive(ready.pid), 'confirmed exit');
  assert.equal(reconcile(ready.id), action === 'crash' ? 'failed' : action);
}

scenario('Two real children share Agents without changing server focus; reconcile lost replies and deliver once', async trace => {
  const first = agentsTab();
  assertFocus();
  const second = herdr('pane', 'split', '--pane', first.pane_id, '--direction', 'right', '--cwd', repo, '--no-focus').pane;
  assert.equal(first.tab_id, second.tab_id);
  assert.equal(first.workspace_id, parent.workspace_id);
  assertFocus();
  const [a, b] = await Promise.all([launch(first), launch(second)]);
  assertFocus();
  assert.equal(reconcile(a.id), 'running');
  assert.equal(reconcile(b.id), 'running');
  const starts = readFileSync(`${root}/starts`, 'utf8').trim().split('\n');
  for (const child of [a, b]) assert.equal(starts.filter(id => id === child.id).length, 1);
  await assert.rejects(finish({ ...a, start: 'wrong' }, 'cancelled'), /identity mismatch/);
  assert.equal(reconcile(a.id), 'running');
  await finish(a, 'completed');
  const result = load(`${a.id}-result`);
  assert.equal(result.report.length, 65536);
  // Use a fresh process each time: no in-memory dedup state survives a reload.
  const deliver = () => exec(process.execPath, '--input-type=module', '-e', `
    import { load, save, root } from './fixture.ts';
    import { existsSync } from 'node:fs';
    const event = load('${a.id}-result');
    const key = event.id + '-' + event.seq + '-ack';
    const seen = existsSync(root + '/' + key + '.json');
    if (!seen) save(key, true);
    console.log(seen ? 'duplicate' : 'delivered');
  `) === 'delivered';
  assert.deepEqual([deliver(), deliver()], [true, false]);
  herdr('pane', 'close', a.pane);
  assert.equal(reconcile(b.id), 'running');
  await finish(b, 'cancelled');
  await assert.rejects(launch(second, b.id), /unsafe resume/);
  herdr('pane', 'close', b.pane);
  assert.deepEqual(panes().map(p => p.pane_id), [parent.pane_id]);
  assertFocus();
  Object.assign(trace, { launches: 2, focusedParent: true, mismatchedStopRefused: true, reportBytes: result.report.length, deliveries: 1 });
});

scenario('Cooperative interruption, explicit resume, blocked help and assignment-scoped notification limits', async trace => {
  const pane = agentsTab();
  const a = await launch(pane);
  await finish(a, 'interrupted');
  const b = await launch(pane, a.id);
  assert.notEqual(b.id, a.id);
  assert.equal(b.step, 2);
  await finish(b, 'blocked');
  assert.match(load(`${b.id}-result`).report, /which file/);
  const notices = [1, 2, 3, 4, 5].map(i => load(`${b.id}-notice-${i}`).ms);
  assert.deepEqual(notices, [0, 60000, 120000, 180000, 240000]);
  assert.ok(!exists(`${b.id}-notice-6`));
  await assert.rejects(launch(pane, a.id), /unsafe resume/);
  const c = await launch(pane, b.id);
  assert.equal(c.step, 3);
  assert.equal(admitNotification(load(`${c.id}-checkpoint`).notifications, 360000), false);
  await finish(c, 'completed');
  herdr('pane', 'close', pane.pane_id);
  Object.assign(trace, { steps: [a.step, b.step, c.step], notices, outcomes: ['interrupted', 'blocked', 'completed'] });
});

scenario('Crash preserves progress; missing checkpoint prevents resume; lost owner stops its child', async trace => {
  const pane = agentsTab();
  const a = await launch(pane);
  await finish(a, 'crash');
  assert.equal(load(`${a.id}-checkpoint`).step, 1);
  const b = await launch(pane);
  await finish(b, 'interrupted');
  writeFileSync(`${root}/${b.id}-checkpoint.json`, '{broken');
  await assert.rejects(launch(pane, b.id), SyntaxError);
  unlinkSync(`${root}/${b.id}-checkpoint.json`);
  await assert.rejects(launch(pane, b.id), { code: 'ENOENT' });
  const owner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)']);
  try {
    const c = await launch(pane, undefined, owner.pid);
    owner.kill('SIGKILL');
    await until(() => !alive(c.pid), 'child exit after owner death');
    assert.ok(exists(`${c.id}-parent-lost`) && exists(`${c.id}-checkpoint`));
  } finally { if (owner.exitCode === null && !owner.signalCode) owner.kill(); }
  Object.assign(trace, { crash: 'failed', missingCheckpoint: 'refused', ownerDeath: 'confirmed child exit' });
});

scenario('Uncertain identity prevents stop; unexpected pane closure is not a successful result', async trace => {
  const pane = agentsTab();
  const child = await launch(pane);
  save(`${child.id}-ready`, { ...child, start: 'stale' });
  assert.equal(reconcile(child.id), 'uncertain');
  await assert.rejects(finish(load(`${child.id}-ready`), 'cancelled'), /identity mismatch/);
  assert.equal(exists(`${child.id}-command`), false);
  assert.equal(alive(child.pid), true);
  save(`${child.id}-ready`, child);
  assert.equal(reconcile(child.id), 'running');
  herdr('pane', 'close', pane.pane_id);
  await until(() => !alive(child.pid), 'process disappearance after pane loss');
  assert.equal(reconcile(child.id), 'failed');
  assertFocus();
  Object.assign(trace, { identityMismatch: 'uncertain', stopIssued: false, paneLoss: 'failed after confirmed exit' });
});

scenario('Worktree uses committed state, survives completion, refuses unsafe removal and retains its branch', async trace => {
  const created = herdr('worktree', 'create', '--cwd', repo, '--branch', 'probe', '--base', 'HEAD', '--path', work, '--no-focus', '--trust-repository');
  const workspace = created.workspace.workspace_id;
  assert.notEqual(workspace, parent.workspace_id);
  assert.equal(realpathSync(created.worktree.path), work);
  assert.equal(readFileSync(`${work}/file`, 'utf8'), 'committed');
  assertFocus();
  const child = await launch(created.root_pane);
  function remove(authorized: boolean) {
    if (!authorized || reconcile(child.id) !== 'completed') throw Error('not authorized or not stopped');
    const listing = herdr('worktree', 'list', '--cwd', repo, '--trust-repository').worktrees;
    const target = listing.find(w => w.open_workspace_id === workspace);
    if (target?.path !== work || target.branch !== 'probe' || realpathSync(work) !== work ||
        herdr('pane', 'list', '--workspace', workspace).panes.length !== 1 ||
        git(work, 'worktree', 'list', '--porcelain').includes('locked') ||
        git(work, 'status', '--porcelain', '--ignored', '--untracked-files=all')) throw Error('unsafe checkout');
    herdr('worktree', 'remove', '--workspace', workspace, '--trust-repository');
  }
  assert.throws(() => remove(true), /not stopped/);
  await finish(child, 'completed');
  assert.ok(existsSync(work));
  assert.throws(() => remove(false), /not authorized/);
  writeFileSync(`${work}/extra`, 'unsaved');
  assert.throws(() => remove(true), /unsafe checkout/);
  assert.equal(readFileSync(`${work}/extra`, 'utf8'), 'unsaved');
  unlinkSync(`${work}/extra`);
  git(repo, 'worktree', 'lock', work);
  assert.throws(() => remove(true), /unsafe checkout/);
  git(repo, 'worktree', 'unlock', work);
  remove(true);
  assert.ok(!existsSync(work));
  assert.equal(git(repo, 'rev-parse', 'refs/heads/probe'), git(repo, 'rev-parse', 'HEAD'));
  assert.equal(readFileSync(`${repo}/file`, 'utf8'), 'parent-only');
  assertFocus();
  Object.assign(trace, { isolated: true, retained: true, refused: ['active', 'unauthorized', 'dirty', 'locked'], branchPreserved: true });
});
