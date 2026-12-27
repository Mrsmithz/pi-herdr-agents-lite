import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { checkExtension } from './extension.ts';
import { connectDelivery, createHost, type ExecutionEvent } from '../../src/api.ts';
import { currentWorkspace, LegacyPanes, type Pane } from '../../src/legacy.ts';
import { retainedPanes } from '../../src/diagnostics.ts';
import { identify, observe } from '../../src/identity.ts';
import { interruptPane, listWorktrees, recoverPane, removeWorktree, resumePane, runPane, type PaneRuntime } from '../../src/supervisor.ts';

const root = process.env.XDG_RUNTIME_DIR!;
assert.match(root, /^(?:\/private)?\/tmp\/lite-test\.[a-zA-Z0-9]+$/);
assert.equal(process.env.HERDR_SOCKET_PATH, join(root, 'herdr.sock'));
assert.equal(process.env.HOME, join(root, 'home'));
const cwd = join(root, "caller ' dir");
const data = join(root, 'pi', 'pi-herdr-agents-lite');
const read = (path: string) => readFileSync(path, 'utf8');
const traces = () => existsSync(join(root, 'trace')) ? read(join(root, 'trace')) : '';
const herdr = (...args: string[]) => JSON.parse(execFileSync('herdr', args, { encoding: 'utf8', timeout: 5000 })).result;
async function until(check: () => boolean, timeout = 6000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(`Condition not met. Trace: ${traces()}`);
}

const launch = { name: 'read only', task: 'wait for exit', model: 'fixture/alpha', thinking: 'medium', tools: [] };

test('private Legacy server supervises real Pi children', { timeout: 100_000 }, async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('Unexpected parent network request'); });
  mkdirSync(cwd);
  const server = spawn('herdr', ['server'], { cwd, stdio: 'ignore', env: {
    ...process.env, NODE_OPTIONS: `--import=${new URL('provider.ts', import.meta.url).href}`,
  } });
  const stopped = once(server, 'exit');
  t.after(async () => {
    server.kill();
    await stopped;
  });
  await until(() => existsSync(process.env.HERDR_SOCKET_PATH!));
  assert.deepEqual(herdr('workspace', 'list').workspaces, []);
  const parent: Pane = herdr('workspace', 'create', '--label', 'Parent', '--cwd', cwd, '--focus').root_pane;
  await t.test('a pane can reach its own Herdr binary without a shell PATH entry', async () => {
    const path = process.env.PATH!;
    const binary = execFileSync('/bin/sh', ['-c', 'command -v herdr'], { encoding: 'utf8' }).trim();
    try {
      process.env.HERDR_PANE_ID = parent.pane_id;
      process.env.HERDR_BIN_PATH = binary;
      process.env.PATH = join(root, 'missing');
      assert.equal(await currentWorkspace(), parent.workspace_id);
      delete process.env.HERDR_BIN_PATH;
      await assert.rejects(currentWorkspace(), { code: 'HERDR_UNAVAILABLE', message: /PATH/ });
    } finally {
      process.env.PATH = path;
      delete process.env.HERDR_BIN_PATH;
      delete process.env.HERDR_PANE_ID;
    }
  });
  const list = (): (Pane & { focused: boolean; label?: string })[] => herdr('pane', 'list', '--workspace', parent.workspace_id).panes;
  const sidebar = (): { pane_id: string; title: string; agent_status: string; display_agent: string }[] => herdr('agent', 'list').agents;
  const runtime: PaneRuntime = {
    sessionId: 'session', cwd, panes: new LegacyPanes(parent.workspace_id, parent.pane_id), apiKey: 'synthetic-key',
    model: { api: 'openai-completions', provider: 'fixture', id: 'alpha', name: 'Alpha',
      baseUrl: 'https://fixture.invalid/v1', reasoning: true, input: ['text'],
      contextWindow: 8192, maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  };
  await t.test('preflight rejects unknown tools and unavailable search binaries without creating a pane', async () => {
    await assert.rejects(runPane({ ...launch, tools: ['agent_launch'] }, runtime), { code: 'UNKNOWN_TOOL' });
    const bin = join(root, 'pi', 'bin');
    mkdirSync(bin);
    for (const [tool, binary] of [['grep', 'rg'], ['find', 'fd']] as const) {
      const path = join(bin, binary);
      writeFileSync(path, '', { mode: 0o600 });
      await assert.rejects(runPane({ ...launch, tools: [tool] }, runtime), { code: 'TOOL_UNAVAILABLE' });
      const host = createHost({ cwd, sessionId: 'health', activeTools: () => [tool], resolve: async () => assert.fail() });
      assert.match((await host.health()).missing.join(','), new RegExp(binary));
      unlinkSync(path);
    }
    assert.equal(list().length, 1);
    assert.equal(existsSync(data), false);
    assert.equal(traces(), '');
  });
  await t.test('cleanup waits for a prompt command but leaves a persistently busy pane alone', async () => {
    for (const seconds of [0.6, 30]) {
      const target = await runtime.panes.create(cwd, 'Prompt');
      const present = () => list().some(p => p.terminal_id === target.terminal_id);
      const info = () => herdr('pane', 'process-info', '--pane', target.pane_id).process_info;
      const shell = identify(info().shell_pid);
      execFileSync('herdr', ['pane', 'run', target.pane_id, `sleep ${seconds}`], { timeout: 5000 });
      await until(() => info().foreground_processes.some((p: { pid: number }) => p.pid !== shell.pid));
      await runtime.panes.close(target, shell);
      if (seconds === 30) {
        assert.ok(present());
        execFileSync('herdr', ['pane', 'send-keys', target.pane_id, 'ctrl+c'], { timeout: 5000 });
        await until(() => info().foreground_processes[0]?.pid === shell.pid);
        herdr('pane', 'close', target.pane_id);
      }
      assert.equal(present(), false);
    }
  });
  const control = new AbortController();
  const held = runPane({ ...launch, name: 'Research', task: 'hold' }, runtime, control.signal);
  const delayed = runPane(launch, runtime);
  const results = join(data, 'results');
  await until(() => traces().split(' request').length === 3 && readdirSync(results).some(f => f.endsWith('.report.json')));
  const panes = list();
  assert.equal(panes.find(p => p.focused)?.pane_id, parent.pane_id);
  const agents = panes.filter(p => p.pane_id !== parent.pane_id);
  assert.equal(agents.length, 2);
  assert.deepEqual(agents.map(p => p.label).sort(), ['Research', 'read only']);
  const research = agents.find(p => p.label === 'Research');
  assert.ok(research);
  const screen = () => execFileSync('herdr', ['pane', 'read', research.pane_id, '--source', 'visible'], { encoding: 'utf8' });
  await until(() => screen().includes('[Research]') && screen().includes('Working'));
  assert.doesNotMatch(screen(), /synthetic-key|pane-child|wait for exit/);
  assert.equal(new Set(agents.map(p => p.tab_id)).size, 1);
  assert.equal(agents[0]?.tab_id, parent.tab_id);
  const rows = sidebar();
  assert.deepEqual(rows.map(row => row.pane_id).sort(), agents.map(p => p.pane_id).sort());
  assert.deepEqual(rows.map(row => row.title).sort(), ['Research', 'read only']);
  assert.ok(rows.every(row => row.agent_status === 'working' && row.display_agent === row.title));
  assert.equal(readdirSync(results).length, 1);
  writeFileSync(join(root, 'release'), '');
  const complete = await delayed;
  assert.ok(complete.state === 'finished' && complete.outcome === 'completed');
  assert.equal(complete.report, 'fixture report');
  assert.ok(traces().includes(`${complete.executionId} exiting`));
  assert.equal(list().length, 2);
  assert.deepEqual(sidebar().map(row => row.pane_id), [research.pane_id]);
  control.abort();
  const cancelled = await held;
  assert.ok(cancelled.state === 'finished' && cancelled.outcome === 'cancelled');
  assert.ok(traces().includes(`${cancelled.executionId} aborted`));
  assert.deepEqual(list().map(p => p.pane_id), [parent.pane_id]);
  await t.test('the pane shows assistant progress and active tools before the shell finishes', async () => {
    writeFileSync(join(cwd, 'input.txt'), 'private-file');
    const run = runPane({ ...launch, name: 'Check', task: 'private assignment', tools: ['read', 'bash'] }, runtime);
    try {
      await until(() => existsSync(join(cwd, 'working')));
      const pane = list().find(p => p.label === 'Check');
      assert.ok(pane);
      const visible = () => execFileSync('herdr', ['pane', 'read', pane.pane_id, '--source', 'visible'], { encoding: 'utf8' });
      await until(() => visible().includes('step:42') && visible().includes('Elapsed'));
      const output = visible();
      assert.match(output, /Checking inputs\./);
      assert.match(output, /read.*input\.txt/);
      assert.match(output, /\$ printf/);
      assert.match(output, /\[Check\] — 2 tools/);
      assert.match(output, /─+ .*Working ─+/);
      assert.match(output, /↑24 ↓16 0\.2%\/8\.2k/);
      assert.match(output, /alpha • medium/);
      assert.doesNotMatch(output, /private-file|synthetic-key|pane-child/);
      const toggle = () => execFileSync('herdr', ['pane', 'send-keys', pane.pane_id, 'ctrl+o'], { timeout: 5000 });
      toggle();
      await until(() => visible().includes('private-file'));
      toggle();
      await until(() => !visible().includes('private-file'));
    } finally {
      writeFileSync(join(cwd, 'finish'), '');
      const result = await run;
      assert.ok(result.state === 'finished' && result.outcome === 'completed');
      assert.equal(result.report, 'finished checks');
      assert.deepEqual(list().map(p => p.pane_id), [parent.pane_id]);
    }
  });
  const force = new AbortController();
  const stuck = runPane({ ...launch, task: 'ignore stop' }, runtime, force.signal);
  await until(() => traces().split(' request').length === 4);
  force.abort();
  const killed = await stuck;
  assert.ok(killed.state === 'finished' && killed.outcome === 'cancelled');
  assert.ok(traces().includes(`${killed.executionId} term`));
  assert.equal(list().length, 1);
  const crash = await runPane({ ...launch, task: 'crash once' }, runtime);
  assert.ok(crash.state === 'finished' && crash.outcome === 'failed');
  assert.equal(list().length, 2);
  assert.equal(list().find(p => p.focused)?.pane_id, parent.pane_id);
  assert.deepEqual(sidebar(), []);
  for (const result of [complete, cancelled, killed, crash]) {
    const file = `${result.executionId}.json`;
    const record = read(join(data, 'executions', file));
    assert.doesNotMatch(record, /synthetic-key|wait for exit/);
    assert.equal(observe(JSON.parse(record).child), 'exited');
    assert.deepEqual(JSON.parse(read(join(results, file))), result);
  }
  const owner = spawn(process.execPath, ['--input-type=module', '-e', `
    import { runPane } from './src/supervisor.ts';
    import { LegacyPanes } from './src/legacy.ts';
    const { launch, runtime, parent } = await new Response(process.stdin).json();
    await runPane(launch, { ...runtime, panes: new LegacyPanes(parent.workspace_id, parent.pane_id) });
  `], { stdio: ['pipe', 'ignore', 'inherit'] });
  t.after(() => { owner.kill(); });
  const ownerExit = once(owner, 'exit');
  owner.stdin.end(JSON.stringify({ launch: { ...launch, task: 'ignore stop' }, runtime, parent }));
  await until(() => traces().split(' request').length === 6);
  const abandoned = traces().trim().split('\n').at(-1)?.split(' ')[0];
  const orphan = JSON.parse(read(join(data, 'executions', `${abandoned}.json`)));
  assert.equal(orphan.parent.pid, owner.pid);
  owner.kill('SIGKILL');
  await ownerExit;
  await until(() => observe(orphan.child) === 'exited', 14_000);
  assert.ok(traces().includes(`${abandoned} term`));
  await until(() => sidebar().length === 0);
  await t.test('recovery requires the owning session and never starts an execution', async () => {
    const before = traces();
    const different = { sessionId: 'other' };
    assert.throws(() => recoverPane(complete.executionId, different), { code: 'SESSION_MISMATCH' });
    assert.throws(() => recoverPane('../other', runtime), { code: 'INVALID_EXECUTION_ID' });
    assert.deepEqual(recoverPane(complete.executionId, runtime), complete);
    assert.deepEqual(recoverPane(cancelled.executionId, runtime), cancelled);
    await assert.rejects(resumePane({ executionId: cancelled.executionId }, runtime), { code: 'NOT_RESUMABLE' });
    const recovered = recoverPane(orphan.executionId, runtime);
    assert.ok(recovered.state === 'finished' && recovered.outcome === 'failed');
    assert.deepEqual(recoverPane(orphan.executionId, runtime), recovered);
    assert.equal(traces(), before);
  });
  await t.test('an explicit resume can continue after a confirmed child crash', async () => {
    const next = await resumePane({ executionId: crash.executionId }, runtime);
    assert.ok(next.state === 'finished' && next.outcome === 'completed');
    assert.equal(next.assignmentId, crash.assignmentId);
    assert.deepEqual(recoverPane(crash.executionId, runtime), crash);
  });
  const checkout = join(cwd, 'project');
  execFileSync('git', ['init', '-q', checkout]);
  await t.test('all seven tools run in the requested checkout and return results to Pi', async () => {
    const tools = ['read', 'bash', 'find', 'write', 'edit', 'grep', 'ls'];
    const result = await runPane({ ...launch, cwd: 'project', task: 'exercise tools', tools }, runtime);
    assert.ok(result.state === 'finished' && result.outcome === 'completed', JSON.stringify(result));
    assert.equal(result.report, 'all tools ran');
    assert.equal(read(join(checkout, 'sample.txt')), 'after');
    assert.equal(existsSync(join(cwd, 'sample.txt')), false);
    assert.equal(list().length, 3);
  });
  await t.test('cancellation reaches a running shell command', async () => {
    const abort = new AbortController();
    const run = runPane({ ...launch, cwd: 'project', task: 'long shell', tools: ['bash'] }, runtime, abort.signal);
    const pidFile = join(checkout, 'shell.pid');
    await until(() => existsSync(pidFile) && Boolean(read(pidFile).trim()));
    const shell = identify(Number(read(pidFile)));
    abort.abort();
    const result = await run;
    assert.ok(result.state === 'finished' && result.outcome === 'cancelled');
    assert.equal(observe(shell), 'exited');
  });
  await t.test('interruption drains the active tool result before resuming', async () => {
    const pidFile = join(checkout, 'shell.pid');
    unlinkSync(pidFile);
    const run = runPane({ ...launch, cwd: 'project', task: 'long shell', tools: ['bash'] }, runtime);
    await until(() => existsSync(pidFile) && Boolean(read(pidFile).trim()));
    const shell = identify(Number(read(pidFile)));
    const executionId = traces().trim().split('\n').at(-1)!.split(' ')[0]!;
    interruptPane(executionId, runtime);
    const stopped = await run;
    assert.ok(stopped.state === 'finished' && stopped.outcome === 'interrupted');
    assert.equal(observe(shell), 'exited');
    const next = await resumePane({ executionId }, runtime);
    assert.ok(next.state === 'finished' && next.outcome === 'completed');
    assert.equal(read(pidFile).trim(), String(shell.pid));
  });
  await t.test('a read-only child cannot execute a write or continue after denial', async () => {
    const denied = await runPane({ ...launch, cwd: 'project', task: 'denied write', tools: ['read'] }, runtime);
    assert.ok(denied.state === 'finished' && denied.outcome === 'failed');
    assert.deepEqual(traces().split('\n').filter(line => line.startsWith(denied.executionId)), [
      `${denied.executionId} request`, `${denied.executionId} attempt-write`,
    ]);
    await assert.rejects(resumePane({ executionId: denied.executionId }, runtime), { code: 'NOT_RESUMABLE' });
    assert.equal(existsSync(join(checkout, 'forbidden')), false);
    assert.equal(existsSync(join(cwd, 'forbidden')), false);
  });
  await t.test('a surviving shell blocks checkout reuse and an unconfirmed effect prevents resume', async () => {
    const count = list().length;
    const crashed = await runPane({ ...launch, task: 'crash during tool', tools: ['bash'], cwd: 'project' }, runtime);
    assert.equal(crashed.state, 'uncertain');
    assert.equal(recoverPane(crashed.executionId, runtime).state, 'uncertain');
    await assert.rejects(runPane({ ...launch, tools: ['write'], cwd: 'project' }, runtime), { code: 'CHECKOUT_UNCERTAIN' });
    writeFileSync(join(checkout, 'release-shell'), '');
    await until(() => recoverPane(crashed.executionId, runtime).state === 'finished');
    const final = recoverPane(crashed.executionId, runtime);
    assert.ok(final.state === 'finished' && final.outcome === 'failed');
    assert.equal(list().length, count + 1);
    assert.equal(read(join(checkout, 'started.txt')), 'started\n');
    const before = traces();
    await assert.rejects(resumePane({ executionId: crashed.executionId }, runtime), { code: 'UNCONFIRMED_TOOL' });
    assert.equal(traces(), before);
  });
  await t.test('interrupt, reload, race two resumes and continue the latest execution only', async () => {
    const started = Promise.withResolvers<{ assignmentId: string; executionId: string }>();
    const first = runPane({ ...launch, task: 'pause after write', tools: ['write'], cwd: 'project' },
      { ...runtime, onStarted: started.resolve });
    const { executionId, assignmentId } = await Promise.race([started.promise, first]);
    await until(() => traces().includes(`${executionId} waiting`));
    const reloaded = await import(new URL('../../src/execution.ts?reload', import.meta.url).href);
    assert.equal(reloaded.recoverPane(executionId, runtime).state, 'running');
    assert.throws(() => interruptPane(executionId, { sessionId: 'other' }), { code: 'SESSION_MISMATCH' });
    await assert.rejects(resumePane({ executionId }, runtime), { code: 'NOT_FINISHED' });
    reloaded.interruptPane(executionId, runtime);
    const stopped = await first;
    assert.ok(stopped.state === 'finished' && stopped.outcome === 'interrupted');
    assert.equal(stopped.assignmentId, assignmentId);
    assert.ok(traces().includes(`${executionId} interrupted`));
    assert.deepEqual(recoverPane(executionId, runtime), stopped);
    const file = join(checkout, 'once.txt');
    assert.equal(read(file), 'initial');
    writeFileSync(file, 'subsequent edit');
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid',
      'commit', '--allow-empty', '-qm', 'new revision'], { cwd: checkout });
    const before = traces();
    const request = { executionId, message: 'finish now' };
    for (const extra of [{ tools: ['bash'] }, { model: launch.model }, { cwd }, { message: ' ' }]) {
      await assert.rejects(resumePane({ ...request, ...extra }, runtime), { code: 'INVALID_RESUME' });
    }
    await assert.rejects(resumePane(request, { ...runtime, sessionId: 'other' }), { code: 'SESSION_MISMATCH' });
    await assert.rejects(resumePane(request, { ...runtime, allowedTools: ['read'] }), {
      code: 'TOOL_DENIED', message: 'Parent session does not allow: write. No child started. Resume requires the original tool permissions.',
    });
    await assert.rejects(resumePane(request, { ...runtime, apiKey: '' }), { code: 'MISSING_AUTH' });
    await assert.rejects(resumePane(request, { ...runtime, model: { ...runtime.model, id: 'other' } }), { code: 'MODEL_MISMATCH' });
    await assert.rejects(resumePane(request, { ...runtime, model: { ...runtime.model, baseUrl: 'https://other.invalid' } }), { code: 'ENDPOINT_CHANGED' });
    await assert.rejects(resumePane(request, { ...runtime, model: { ...runtime.model, api: 'openai-codex-responses', compat: {} } }), { code: 'ENDPOINT_CHANGED' });
    renameSync(checkout, `${checkout}.saved`);
    mkdirSync(checkout);
    await assert.rejects(resumePane(request, runtime), { code: 'CHECKOUT_CHANGED' });
    renameSync(`${checkout}.saved`, checkout);
    assert.equal(traces(), before);
    const resumed = await Promise.allSettled([resumePane(request, runtime), resumePane(request, runtime)]);
    const success = resumed.find(r => r.status === 'fulfilled');
    assert.ok(success && success.value.state === 'finished' && success.value.outcome === 'completed', JSON.stringify(resumed));
    assert.equal(success.value.assignmentId, stopped.assignmentId);
    assert.notEqual(success.value.executionId, executionId);
    assert.equal(success.value.report, 'continued once');
    assert.equal(resumed.filter(r => r.status === 'rejected').length, 1);
    assert.equal(traces().slice(before.length), `${success.value.executionId} request\n`);
    await assert.rejects(resumePane(request, runtime), { code: 'SUPERSEDED' });
    const again = await resumePane({ executionId: success.value.executionId }, runtime);
    assert.ok(again.state === 'finished' && again.outcome === 'completed');
    assert.equal(again.report, 'continued twice');
    assert.equal(read(file), 'subsequent edit');
    const meta = JSON.parse(read(join(data, 'executions', `${again.executionId}.json`)));
    const history = join(data, 'executions', meta.history.file);
    assert.doesNotMatch(read(history), /synthetic-key/);
    writeFileSync(history, read(history).replace('finish now', 'altered'));
    await assert.rejects(resumePane({ executionId: again.executionId }, runtime), { code: 'INVALID_CHECKPOINT' });
    assert.deepEqual(recoverPane(executionId, runtime), stopped);
    writeFileSync(join(results, `${again.executionId}.json`), '{}');
    assert.throws(() => recoverPane(again.executionId, runtime), { code: 'INVALID_RESULT' });
    writeFileSync(join(data, 'executions', `${again.executionId}.json`), '{');
    await assert.rejects(resumePane({ executionId: again.executionId }, runtime), { code: 'INVALID_CHECKPOINT' });
  });
  const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const trusted = { ...runtime, cwd: checkout, trustedRepository: checkout };
  const approved = { ...trusted, authorizeRemoval: async () => true };
  await t.test('worktree execution, resume and authorized non-force removal preserve the source and branch', async () => {
    const branch = 'feature/managed';
    const request = { ...launch, worktree: { branch }, task: 'pause after write', tools: ['write'] };
    writeFileSync(join(checkout, 'tracked'), 'committed');
    writeFileSync(join(checkout, '.gitignore'), 'ignored\n');
    git(checkout, 'add', 'tracked', '.gitignore');
    git(checkout, '-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
    writeFileSync(join(checkout, 'tracked'), 'local only');
    await assert.rejects(runPane(request, { ...runtime, cwd: checkout }), { code: 'REPOSITORY_NOT_TRUSTED' });
    await assert.rejects(runPane({ ...request, worktree: { branch, base: 'missing' } }, trusted), { code: 'WORKTREE_GIT_ERROR' });
    assert.deepEqual(listWorktrees(trusted), []);
    const started = Promise.withResolvers<{ executionId: string; worktreeId?: string }>();
    const run = runPane(request, { ...trusted, onStarted: started.resolve });
    const { executionId, worktreeId } = await Promise.race([started.promise, run]);
    assert.ok(worktreeId);
    await until(() => traces().includes(`${executionId} waiting`));
    const [entry] = listWorktrees(trusted);
    assert.ok(entry?.path && entry.state === 'active');
    const path = entry.path;
    assert.equal(entry.worktreeId, worktreeId);
    assert.equal(entry.base, git(checkout, 'rev-parse', 'HEAD'));
    assert.equal(read(join(path, 'tracked')), 'committed');
    assert.equal(read(join(path, 'once.txt')), 'initial');
    assert.equal(read(join(checkout, 'once.txt')), 'subsequent edit');
    assert.equal(list().find(p => p.focused)?.pane_id, parent.pane_id);
    assert.deepEqual(sidebar().map(row => row.display_agent), [request.name]);
    await assert.rejects(removeWorktree(worktreeId, approved), { code: 'WORKTREE_BUSY' });
    interruptPane(executionId, trusted);
    const first = await run;
    assert.ok(first.state === 'finished' && first.outcome === 'interrupted');
    assert.equal(first.worktreeId, worktreeId);
    assert.deepEqual(sidebar(), []);
    await assert.rejects(runPane(request, trusted), { code: 'BRANCH_EXISTS' });
    await assert.rejects(resumePane({ executionId }, runtime), { code: 'REPOSITORY_NOT_TRUSTED' });
    git(path, '-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'new head');
    const tip = git(path, 'rev-parse', 'HEAD');
    const pending = Promise.withResolvers<boolean>();
    const removal = removeWorktree(worktreeId, { ...trusted, authorizeRemoval: () => pending.promise });
    const next = await resumePane({ executionId, message: 'finish now' }, trusted);
    pending.resolve(true);
    await assert.rejects(removal, { code: 'SUPERSEDED' });
    assert.ok(next.state === 'finished' && next.outcome === 'completed' && next.report === 'continued once', JSON.stringify(next));
    assert.equal(next.worktreeId, worktreeId);
    assert.equal(listWorktrees(trusted)[0]?.executionId, next.executionId);
    assert.equal(listWorktrees(trusted)[0]?.state, 'retained');
    const other = { ...approved, sessionId: 'other' };
    assert.deepEqual(listWorktrees(other), []);
    await assert.rejects(removeWorktree(worktreeId, other), { code: 'SESSION_MISMATCH' });
    await assert.rejects(removeWorktree(path, approved), { code: 'INVALID_WORKTREE_ID' });
    await assert.rejects(removeWorktree(worktreeId, trusted), { code: 'REMOVAL_NOT_AUTHORIZED' });
    await assert.rejects(removeWorktree(worktreeId, approved), { code: 'WORKTREE_DIRTY' });
    unlinkSync(join(path, 'once.txt'));
    await assert.rejects(removeWorktree(worktreeId, { ...trusted, authorizeRemoval: async target => {
      assert.deepEqual(target, { path, branch, worktreeId });
      writeFileSync(join(path, 'ignored'), 'keep');
      return true;
    } }), { code: 'WORKTREE_DIRTY' });
    assert.equal(read(join(path, 'ignored')), 'keep');
    unlinkSync(join(path, 'ignored'));
    git(path, 'update-index', '--assume-unchanged', 'tracked');
    writeFileSync(join(path, 'tracked'), 'hidden');
    await assert.rejects(removeWorktree(worktreeId, approved), { code: 'WORKTREE_DIRTY' });
    git(path, 'update-index', '--no-assume-unchanged', 'tracked');
    await assert.rejects(removeWorktree(worktreeId, approved), { code: 'WORKTREE_DIRTY' });
    writeFileSync(join(path, 'tracked'), 'committed');
    git(path, 'switch', '-q', '-c', 'unrelated');
    assert.equal(listWorktrees(trusted)[0]?.state, 'orphaned');
    await assert.rejects(removeWorktree(worktreeId, approved), { code: 'CHECKOUT_CHANGED' });
    await assert.rejects(resumePane({ executionId: next.executionId }, trusted), { code: 'CHECKOUT_CHANGED' });
    git(path, 'switch', '-q', branch);
    git(checkout, 'worktree', 'lock', path);
    await assert.rejects(removeWorktree(worktreeId, approved), { code: 'WORKTREE_LOCKED' });
    git(checkout, 'worktree', 'unlock', path);
    const pane = JSON.parse(read(join(data, 'executions', `${next.executionId}.json`))).pane;
    const extra = herdr('pane', 'split', '--pane', pane.pane_id, '--direction', 'right', '--no-focus').pane;
    await assert.rejects(removeWorktree(worktreeId, approved), /HERDR_TARGET/);
    herdr('pane', 'close', extra.pane_id);
    await removeWorktree(worktreeId, approved);
    assert.equal(existsSync(path), false);
    assert.deepEqual(listWorktrees(trusted), []);
    assert.deepEqual(recoverPane(next.executionId, trusted), next);
    await assert.rejects(resumePane({ executionId: next.executionId }, trusted), { code: 'SUPERSEDED' });
    assert.equal(git(checkout, 'rev-parse', `refs/heads/${branch}`), tip);
    assert.equal(read(join(checkout, 'tracked')), 'local only');
  });
  await t.test('API dispatch, help, rate limits, paginated delivery and recovery share one session', async () => {
    const initialCount = list().length;
    const sessionId = 'api';
    const options = { cwd, sessionId, resolve: async () => runtime };
    const host = createHost(options);
    const events: ExecutionEvent[] = [];
    const unsubscribe = host.subscribe(event => events.push(event));
    const delivered: ExecutionEvent[] = [];
    const warnings: string[] = [];
    const detach = connectDelivery(host, sessionId, (event, _result, acknowledge) => {
      if (event.type === 'execution.finished') throw Error('offline');
      delivered.push(event);
      acknowledge();
    }, code => warnings.push(code));
    const request = { name: 'example', model: launch.model, task: 'contact parent', thinking: 'medium' as const, tools: [] };
    const first = await host.launch(request);
    assert.equal(first.state, 'starting');
    assert.equal(host.list().length, 1);
    assert.notEqual(host.result(first.executionId).state, 'finished');
    await until(() => events.some(e => e.type === 'execution.finished'));
    const blocked = host.result(first.executionId);
    assert.ok('report' in blocked && blocked.outcome === 'blocked');
    assert.match(blocked.report, /Which database/);
    assert.equal(blocked.observedModel, request.model);
    assert.equal(blocked.model, request.model);
    assert.equal(blocked.thinking, 'medium');
    assert.ok(blocked.durationMs && blocked.durationMs > 0);
    assert.deepEqual(blocked.usage, { input: 24, output: 16, cacheRead: 0, cacheWrite: 0 });
    assert.deepEqual(events.map(e => e.sequence), [1, 2, 3, 4]);
    assert.deepEqual(events.map(e => e.type), ['execution.state_changed', 'execution.started', 'execution.notification', 'execution.finished']);
    assert.ok(delivered[0]?.type === 'execution.notification' && delivered[0].message === 'Check the migration.');
    assert.equal(delivered.length, 1);
    assert.deepEqual(warnings, ['DELIVERY_FAILED']);
    assert.deepEqual(host.list(), []);
    assert.equal(host.list({ includeFinished: true })[0]?.state, 'finished');
    const other = createHost({ ...options, sessionId: 'other-api' });
    assert.deepEqual(other.list({ includeFinished: true }), []);
    assert.throws(() => other.result(first.executionId), { code: 'SESSION_MISMATCH' });
    detach();
    unsubscribe();
    const replay = () => connectDelivery(host, sessionId, (event, _result, acknowledge) => {
      delivered.push(event);
      acknowledge();
    }, assert.fail);
    replay()();
    const disconnect = replay();
    assert.equal(delivered.length, 2);
    const second = await host.resume({ executionId: first.executionId, message: 'Use the test database.' });
    assert.equal(second.assignmentId, first.assignmentId);
    await until(() => delivered.length >= 3);
    assert.equal(delivered[2]?.type, 'execution.finished', JSON.stringify({ event: delivered[2], trace: traces() }));
    assert.equal(events.length, 4);
    const result = host.result(second.executionId, { limit: 10 });
    assert.ok('report' in result && result.outcome === 'completed');
    assert.equal(result.report, 'continued ');
    assert.equal(result.nextOffset, 10);
    assert.equal(result.length, 18010);
    const end = host.result(second.executionId, { offset: 18008 });
    assert.ok('report' in end && end.report === 'xx' && !('nextOffset' in end));
    assert.throws(() => host.result(second.executionId, { limit: 16385 }), { code: 'INVALID_PAGE' });
    assert.throws(() => host.result(second.executionId, { offset: -1 }), { code: 'INVALID_PAGE' });
    const held = await host.launch({ ...request, task: 'hold' });
    await until(() => host.result(held.executionId).state === 'running');
    let scans = 0;
    const active: string[] = [];
    const snapshot = connectDelivery({ ...host, list(filter) { scans++; return host.list(filter); } },
      sessionId, () => assert.fail('Already acknowledged'), assert.fail, rows => active.push(...rows.map(row => row.executionId)));
    snapshot();
    assert.equal(scans, 1);
    assert.deepEqual(active, [held.executionId]);
    assert.equal(host.cancel(held.executionId).state, 'stopping');
    await until(() => delivered.length === 4);
    const cancelled = host.result(held.executionId);
    assert.ok('outcome' in cancelled && cancelled.outcome === 'cancelled');
    await assert.rejects(host.resume({ executionId: held.executionId }), { code: 'NOT_RESUMABLE' });
    assert.equal(host.list({ includeFinished: true, assignmentId: first.assignmentId }).length, 2);
    const early = await host.launch({ ...request, task: 'hold' });
    host.cancel(early.executionId);
    assert.equal(host.result(early.executionId).state, 'stopping');
    await until(() => delivered.length === 5);
    const stopped = host.result(early.executionId);
    assert.ok('outcome' in stopped && stopped.outcome === 'cancelled');
    assert.ok(!traces().includes(`${early.executionId} request`));
    disconnect();
    replay()();
    assert.equal(delivered.length, 5);
    await until(() => list().length === initialCount);
  });
  await t.test('Pi loads deferred tools, dispatches, reconnects on reload and delivers once', async () => {
    const initialCount = list().length;
    await checkExtension(runtime, parent.pane_id, until);
    await until(() => list().length === initialCount);
  });
  await t.test('only the owning session can reclaim an idle leftover after a close failure', async t => {
    const sessionId = 'cleanup';
    const panes = new LegacyPanes(parent.workspace_id, parent.pane_id);
    t.mock.method(panes, 'close', async () => { throw Error('offline'); });
    const { executionId } = await runPane({ ...launch, task: 'finish now' }, { ...runtime, sessionId, panes });
    const target = JSON.parse(read(join(data, 'executions', `${executionId}.json`))).pane;
    process.env.HERDR_PANE_ID = parent.pane_id;
    try {
      const check = () => {};
      const health = await createHost({ cwd, sessionId, resolve: async () => assert.fail() }).health();
      assert.equal(health.workspace, parent.workspace_id);
      await assert.rejects(retainedPanes('other', check, executionId), /SESSION_MISMATCH/);
      execFileSync('herdr', ['pane', 'run', target.pane_id, 'sleep 30']);
      const info = () => herdr('pane', 'process-info', '--pane', target.pane_id).process_info;
      await until(() => info().foreground_processes[0]?.pid !== info().shell_pid);
      await assert.rejects(retainedPanes(sessionId, check, executionId), /UNSAFE_PANE/);
      execFileSync('herdr', ['pane', 'send-keys', target.pane_id, 'ctrl+c']);
      await until(() => info().foreground_processes[0]?.pid === info().shell_pid);
      assert.match((await retainedPanes(sessionId, check)).join(), /idle/);
      assert.match((await retainedPanes(sessionId, check, executionId)).join(), /closed/);
      assert.deepEqual(await retainedPanes(sessionId, check), []);
      assert.ok(!list().some(p => p.pane_id === target.pane_id));
    } finally { delete process.env.HERDR_PANE_ID; }
  });
  const before = traces();
  const retained = list().length;
  writeFileSync(join(root, 'wrong-pane'), '');
  const unknown = await runPane(launch, runtime);
  assert.equal(unknown.state, 'uncertain');
  const uncertain = createHost({ cwd, sessionId: runtime.sessionId, resolve: async () => runtime }).result(unknown.executionId);
  assert.ok('error' in uncertain && uncertain.error.stage === 'receipt');
  assert.match(uncertain.error.message, /never blindly relaunch/);
  assert.deepEqual(recoverPane(unknown.executionId, runtime), unknown);
  await assert.rejects(runPane({ ...launch, tools: ['write'] }, runtime), { code: 'CHECKOUT_UNCERTAIN' });
  await assert.rejects(resumePane({ executionId: unknown.executionId }, runtime), { code: 'NOT_FINISHED' });
  assert.equal(traces(), before);
  assert.equal(list().length, retained + 1);
  assert.equal(existsSync(join(results, `${unknown.executionId}.json`)), false);
  await t.test('uncertain and orphaned checkouts remain untouched', async () => {
    const stopped = await runPane({ ...launch, worktree: { branch: 'uncertain', base: 'HEAD~1' } }, trusted);
    assert.ok(stopped.state === 'uncertain' && stopped.worktreeId);
    const [tree] = listWorktrees(trusted);
    assert.ok(tree?.path && tree.state === 'uncertain');
    assert.equal(tree.base, git(checkout, 'rev-parse', 'HEAD~1'));
    await assert.rejects(removeWorktree(stopped.worktreeId, approved), { code: 'WORKTREE_BUSY' });
    unlinkSync(join(data, 'executions', `${stopped.executionId}.json`));
    assert.equal(listWorktrees(trusted)[0]?.state, 'orphaned');
    await assert.rejects(removeWorktree(stopped.worktreeId, approved), { code: 'EXECUTION_NOT_FOUND' });
    assert.ok(existsSync(tree.path));
    assert.equal(traces(), before);
  });
});
