import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { LegacyPanes, type Pane } from '../../src/legacy.ts';
import { identify, observe } from '../../src/identity.ts';
import { interruptPane, recoverPane, resumePane, runPane, type PaneRuntime } from '../../src/supervisor.ts';

const root = process.env.XDG_RUNTIME_DIR!;
assert.match(root, /^\/tmp\/lite-test\.[a-zA-Z0-9]+$/);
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

test('private Legacy server supervises real Pi children', { timeout: 50_000 }, async t => {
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
  const list = (): (Pane & { focused: boolean })[] => herdr('pane', 'list', '--workspace', parent.workspace_id).panes;
  const runtime: PaneRuntime = {
    sessionId: 'session', cwd, panes: new LegacyPanes(parent.workspace_id), apiKey: 'synthetic-key',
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
      unlinkSync(path);
    }
    assert.equal(list().length, 1);
    assert.equal(existsSync(data), false);
    assert.equal(traces(), '');
  });
  const control = new AbortController();
  const held = runPane({ ...launch, task: 'hold' }, runtime, control.signal);
  const delayed = runPane(launch, runtime);
  const results = join(data, 'results');
  await until(() => traces().split(' request').length === 3 && readdirSync(results).some(f => f.endsWith('.report.json')));
  const panes = list();
  assert.equal(panes.find(p => p.focused)?.pane_id, parent.pane_id);
  const agents = panes.filter(p => p.pane_id !== parent.pane_id);
  assert.equal(agents.length, 2);
  assert.equal(new Set(agents.map(p => p.tab_id)).size, 1);
  assert.notEqual(agents[0]?.tab_id, parent.tab_id);
  assert.equal(readdirSync(results).length, 1);
  writeFileSync(join(root, 'release'), '');
  const complete = await delayed;
  assert.ok(complete.state === 'finished' && complete.outcome === 'completed');
  assert.equal(complete.report, 'fixture report');
  assert.ok(traces().includes(`${complete.executionId} exiting`));
  assert.equal(list().length, 2);
  control.abort();
  const cancelled = await held;
  assert.ok(cancelled.state === 'finished' && cancelled.outcome === 'cancelled');
  assert.ok(traces().includes(`${cancelled.executionId} aborted`));
  assert.deepEqual(list().map(p => p.pane_id), [parent.pane_id]);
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
    const { launch, runtime, workspace } = await new Response(process.stdin).json();
    await runPane(launch, { ...runtime, panes: new LegacyPanes(workspace) });
  `], { stdio: ['pipe', 'ignore', 'inherit'] });
  t.after(() => { owner.kill(); });
  const ownerExit = once(owner, 'exit');
  owner.stdin.end(JSON.stringify({ launch: { ...launch, task: 'ignore stop' }, runtime, workspace: parent.workspace_id }));
  await until(() => traces().split(' request').length === 6);
  const abandoned = traces().trim().split('\n').at(-1)?.split(' ')[0];
  const orphan = JSON.parse(read(join(data, 'executions', `${abandoned}.json`)));
  assert.equal(orphan.parent.pid, owner.pid);
  owner.kill('SIGKILL');
  await ownerExit;
  await until(() => observe(orphan.child) === 'exited', 14_000);
  assert.ok(traces().includes(`${abandoned} term`));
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
  await t.test('an unconfirmed tool effect blocks resume even after confirmed child exit', async () => {
    const count = list().length;
    const crashed = await runPane({ ...launch, task: 'crash during tool', tools: ['bash'], cwd: 'project' }, runtime);
    assert.ok(crashed.state === 'finished' && crashed.outcome === 'failed');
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
    await assert.rejects(resumePane(request, { ...runtime, allowedTools: ['read'] }), { code: 'TOOL_DENIED' });
    await assert.rejects(resumePane(request, { ...runtime, apiKey: '' }), { code: 'MISSING_AUTH' });
    await assert.rejects(resumePane(request, { ...runtime, model: { ...runtime.model, id: 'other' } }), { code: 'MODEL_MISMATCH' });
    await assert.rejects(resumePane(request, { ...runtime, model: { ...runtime.model, baseUrl: 'https://other.invalid' } }), { code: 'ENDPOINT_CHANGED' });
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
  const before = traces();
  const retained = list().length;
  writeFileSync(join(root, 'wrong-pane'), '');
  const unknown = await runPane(launch, runtime);
  assert.equal(unknown.state, 'uncertain');
  assert.deepEqual(recoverPane(unknown.executionId, runtime), unknown);
  await assert.rejects(resumePane({ executionId: unknown.executionId }, runtime), { code: 'NOT_FINISHED' });
  assert.equal(traces(), before);
  assert.equal(list().length, retained + 1);
  assert.equal(existsSync(join(results, `${unknown.executionId}.json`)), false);
});
