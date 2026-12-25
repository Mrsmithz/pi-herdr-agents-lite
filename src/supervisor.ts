import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { channel, withChannel } from './channel.ts';
import { directory, prepareChild, type ChildRuntime } from './child.ts';
import { identify, observe, type Identity } from './identity.ts';
import { parseLaunch } from './launch.ts';
import { LegacyPanes, owns, type Pane } from './legacy.ts';
import { paneTools } from './pane-tools.ts';

export interface PaneRuntime extends Pick<ChildRuntime, 'cwd' | 'model' | 'apiKey'> {
  sessionId: string;
  panes: LegacyPanes;
}

type Outcome =
  | { state: 'finished'; outcome: 'completed'; report: string }
  | { state: 'finished'; outcome: 'cancelled' | 'failed' }
  | { state: 'uncertain' };

type Execution = { executionId: string; assignmentId: string };
type Owned = { pane: Pane; child: Identity; shell: Identity };

function save(path: string, data: unknown) {
  writeFileSync(`${path}.tmp`, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  renameSync(`${path}.tmp`, path);
}

function receipt(value: unknown, id: string, target: Pane, cwd: string): Identity {
  if (!value || typeof value !== 'object' || !('executionId' in value) || value.executionId !== id ||
      !('pane' in value) || value.pane !== target.pane_id || !('cwd' in value) || value.cwd !== cwd ||
      !('pid' in value) || typeof value.pid !== 'number' || !('start' in value) || typeof value.start !== 'string') {
    throw Error('INVALID_RECEIPT');
  }
  return { pid: value.pid, start: value.start };
}

function reportText(value: unknown) {
  if (value && typeof value === 'object' && 'kind' in value && value.kind === 'report' &&
      'report' in value && typeof value.report === 'string' && value.report.trim()) return value.report;
}

async function confirmExit(child: Identity, socket: Socket) {
  let deadline = Infinity;
  while (performance.now() < deadline) {
    if (socket.destroyed && !Number.isFinite(deadline)) deadline = performance.now() + 15_000;
    const state = observe(child);
    if (state === 'exited') return true;
    if (state === 'uncertain') return observe(child) === 'exited';
    await delay(50);
  }
  return false;
}

export async function runPane(input: unknown, runtime: PaneRuntime, signal?: AbortSignal): Promise<Execution & Outcome> {
  const launch = parseLaunch(input);
  const { sessionId, panes, apiKey } = runtime;
  if (!sessionId.trim() || process.platform !== 'linux') throw Error('INVALID_HOST');
  const cwd = directory(runtime.cwd, launch.cwd);
  launch.cwd = cwd;
  const model = structuredClone(runtime.model);
  prepareChild(launch, { cwd, model, apiKey, fetch, createTool: await paneTools(launch.tools) });
  signal?.throwIfAborted();

  const ids = { assignmentId: randomUUID(), executionId: randomUUID() };
  const { executionId } = ids;
  const root = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'pi-herdr-agents-lite');
  const records = join(root, 'executions');
  const results = join(root, 'results');
  mkdirSync(records, { recursive: true, mode: 0o700 });
  mkdirSync(results, { recursive: true, mode: 0o700 });
  const record = join(records, `${executionId}.json`);
  const constraints = { ...ids, sessionId, parent: identify(process.pid), cwd, model: launch.model,
    thinking: launch.thinking, tools: launch.tools };
  let owned: Owned | undefined;
  let report: string | undefined;
  function checkpoint(state: 'starting' | 'running' | 'stopping' | 'uncertain' | 'finished', pane?: Pane) {
    save(record, { ...constraints, pane, ...owned, state });
  }
  checkpoint('starting');
  const pane = await panes.create(cwd).catch(() => undefined);
  if (!pane) {
    checkpoint('uncertain');
    return { ...ids, state: 'uncertain' };
  }
  checkpoint('starting', pane);
  const exited = await withChannel(async (path, accept) => {
    const shell = await panes.dispatch(pane, executionId, path);
    const client = await accept();
    const { send, receive } = channel(client);
    const child = receipt(await receive(), executionId, pane, cwd);
    if (!await owns(pane, child, executionId)) return false;
    owned = { pane, child, shell };
    checkpoint('starting');

    const run = async () => {
      send({ launch, model, apiKey });
      const ready = await receive().catch(() => undefined);
      if (signal?.aborted) return;
      if (ready !== 'ready' || !await owns(pane, child, executionId)) throw Error('NOT_READY');
      if (signal?.aborted) return;
      client.setTimeout(0);
      checkpoint('running');
      send('start');
      report = reportText(await receive().catch(() => undefined));
      if (report) save(join(results, `${executionId}.report.json`), { ...ids, report });
    };
    let stopRecorded = true;
    const cancel = () => {
      try {
        checkpoint('stopping');
      } catch {
        stopRecorded = false;
      }
      client.destroy();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const monitor = setInterval(() => {
      if (observe(child) !== 'alive') client.destroy();
    }, 1000);
    try {
      if (signal?.aborted) cancel();
      else await run();
      return await confirmExit(child, client) && stopRecorded;
    } finally {
      clearInterval(monitor);
      signal?.removeEventListener('abort', cancel);
    }
  }).catch(() => false);
  if (!owned || !exited) {
    checkpoint('uncertain', pane);
    return { ...ids, state: 'uncertain' };
  }
  const result: Execution & Outcome = signal?.aborted ? { ...ids, state: 'finished', outcome: 'cancelled' }
    : report ? { ...ids, state: 'finished', outcome: 'completed', report }
    : { ...ids, state: 'finished', outcome: 'failed' };
  save(join(results, `${executionId}.json`), result);
  checkpoint('finished');
  if (result.outcome !== 'failed') await panes.close(pane, owned.shell).catch(() => {});
  return result;
}
