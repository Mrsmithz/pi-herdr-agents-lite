import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { LegacyPanes, type Pane } from '../../src/legacy.ts';
import { identify, observe } from '../../src/identity.ts';
import { runPane, type PaneRuntime } from '../../src/supervisor.ts';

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
  const crash = await runPane({ ...launch, task: 'crash' }, runtime);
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
  await t.test('a read-only child cannot execute a write or continue after denial', async () => {
    const denied = await runPane({ ...launch, cwd: 'project', task: 'denied write', tools: ['read'] }, runtime);
    assert.ok(denied.state === 'finished' && denied.outcome === 'failed');
    assert.deepEqual(traces().split('\n').filter(line => line.startsWith(denied.executionId)), [
      `${denied.executionId} request`, `${denied.executionId} attempt-write`,
    ]);
    assert.equal(existsSync(join(checkout, 'forbidden')), false);
    assert.equal(existsSync(join(cwd, 'forbidden')), false);
  });
  const before = traces();
  writeFileSync(join(root, 'wrong-pane'), '');
  const unknown = await runPane(launch, runtime);
  assert.equal(unknown.state, 'uncertain');
  assert.equal(traces(), before);
  assert.equal(list().length, 5);
  assert.equal(existsSync(join(results, `${unknown.executionId}.json`)), false);
});
