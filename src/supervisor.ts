import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { Message } from '@earendil-works/pi-ai';
import { channel, withChannel } from './channel.ts';
import { directory, prepareChild, type ChildRuntime } from './child.ts';
import { communicationNames } from './communication.ts';
import { executionIds, files, live, recordsFor, recoverPane, refuse, type Execution, type RecordData, type Result, type State } from './execution.ts';
import { checkout, digest, newHistory, reopenHistory } from './history.ts';
import { identify, observe, supportedPlatform, type Identity } from './identity.ts';
import { parseLaunch, parseResume, ToolDenied, type LaunchRequest } from './launch.ts';
import { LegacyPanes, owns, releaseAgent, showAgent, type Pane } from './legacy.ts';
import { paneTools } from './pane-tools.ts';
import { reserveShell, shellReleased } from './shell-lease.ts';
import { createManaged, resumeManaged, verifyCheckout, type Managed, type RepositoryAccess } from './worktrees.ts';

export { interruptPane, recoverPane } from './execution.ts';
export { listWorktrees, removeWorktree } from './worktrees.ts';

export interface PaneRuntime extends Pick<ChildRuntime, 'cwd' | 'model' | 'apiKey'>, RepositoryAccess {
  panes: LegacyPanes;
  allowedTools?: readonly LaunchRequest['tools'][number][];
  beforeDispatch?(): void;
  onDispatched?(ids: Execution): void;
  onStarted?(ids: Execution): void;
}

function receipt(value: unknown, id: string, target: Pane, cwd: string): Identity {
  if (!value || typeof value !== 'object' || !('executionId' in value) || value.executionId !== id ||
      !('pane' in value) || value.pane !== target.pane_id || !('cwd' in value) || value.cwd !== cwd ||
      !('pid' in value) || typeof value.pid !== 'number' || !('start' in value) || typeof value.start !== 'string') {
    throw Error('INVALID_RECEIPT');
  }
  return { pid: value.pid, start: value.start };
}

async function confirmExit(child: Identity, socket: Socket) {
  let deadline = Infinity;
  while (performance.now() < deadline) {
    if (socket.destroyed && !Number.isFinite(deadline)) deadline = performance.now() + 15_000;
    const state = observe(child);
    if (state === 'exited') return true;
    if (state === 'uncertain') {
      // Darwin can report an exiting process until its shell reaps it. Only ESRCH proves exit.
      for (let attempt = 0; attempt < 5; attempt++) {
        await delay(50);
        if (observe(child) === 'exited') return true;
      }
      return false;
    }
    await delay(50);
  }
  return false;
}

export async function runPane(input: unknown, runtime: PaneRuntime, signal?: AbortSignal): Promise<Result> {
  return start(parseLaunch(input), runtime, signal);
}

export async function resumePane(input: unknown, runtime: PaneRuntime, signal?: AbortSignal): Promise<Result> {
  const { executionId, message } = parseResume(input);
  const store = files(executionId);
  const prior = store.load(runtime.sessionId);
  store.assertLatest();
  const result = store.result(prior);
  if (result.outcome === 'cancelled' || prior.denied || !prior.child) refuse('NOT_RESUMABLE');
  const launch = parseLaunch({ name: prior.name, model: prior.model, thinking: prior.thinking,
    tools: prior.tools, cwd: prior.cwd, task: message ?? 'Continue the assignment.' });
  return start(launch, runtime, signal, prior);
}

function checkTranscript(history: Message[], launch: LaunchRequest) {
  const pending = new Set<string>();
  for (const m of history) {
    if (m.role === 'assistant') {
      if (`${m.provider}/${m.model}` !== launch.model) refuse('INVALID_CHECKPOINT');
      for (const part of m.content) {
        if (part.type !== 'toolCall') continue;
        if (![...launch.tools, ...communicationNames].some(name => name === part.name)) refuse('NOT_RESUMABLE');
        pending.add(part.id);
      }
    } else if (m.role === 'toolResult') pending.delete(m.toolCallId);
  }
  if (pending.size) refuse('UNCONFIRMED_TOOL');
}

async function start(launch: LaunchRequest, runtime: PaneRuntime, signal?: AbortSignal, prior?: RecordData): Promise<Result> {
  const { sessionId, panes, apiKey, allowedTools, onStarted } = runtime;
  if (allowedTools) {
    const denied = launch.tools.filter(tool => !allowedTools.includes(tool));
    if (denied.length) throw new ToolDenied(denied, prior !== undefined);
  }
  if (!sessionId.trim() || !supportedPlatform()) throw Error('INVALID_HOST');
  const source = directory(runtime.cwd, launch.cwd);
  const { worktree } = launch;
  delete launch.worktree;
  launch.cwd = source;
  const model = structuredClone(runtime.model);
  const endpoint = digest(JSON.stringify([model.api, model.baseUrl]));
  prepareChild(launch, { cwd: source, model, apiKey, fetch, createTool: await paneTools(launch.tools) });
  signal?.throwIfAborted();
  runtime.beforeDispatch?.();
  const assignmentId = prior?.assignmentId ?? randomUUID();
  const executionId = randomUUID();
  const store = files(executionId);
  let managed: Managed | undefined;
  if (worktree) managed = await createManaged(worktree, source, { assignmentId, executionId }, runtime);
  const cwd = managed?.path ?? source;
  launch.cwd = cwd;
  const current = checkout(cwd);
  for (const record of recordsFor(sessionId)) {
    if (record.state === 'finished' || (current.directory !== record.checkout.directory &&
        (!current.git || current.git !== record.checkout.git))) continue;
    if (recoverPane(record.executionId, runtime).state === 'uncertain') refuse('CHECKOUT_UNCERTAIN');
  }
  let history: Message[] = [];
  let log: Awaited<ReturnType<typeof newHistory>>;
  if (prior) {
    if (prior.endpoint !== endpoint) refuse('ENDPOINT_CHANGED');
    if (cwd !== prior.cwd || current.directory !== prior.checkout.directory || current.git !== prior.checkout.git) {
      refuse('CHECKOUT_CHANGED');
    }
    const previous = files(prior.executionId);
    previous.assertLatest();
    const restored = await reopenHistory(store.records, assignmentId, cwd, prior.history);
    history = restored.messages;
    checkTranscript(history, launch);
    log = restored.log;
    const revision = current.head !== prior.checkout.head
      ? `HEAD changed from ${prior.checkout.head ?? 'unborn'} to ${current.head ?? 'unborn'}. ` : '';
    launch.task = `${revision}Reassess the current checkout, including uncommitted changes, before continuing. ` +
      `Do not repeat work without checking its effects.\n\n${launch.task}`;
    signal?.throwIfAborted();
    runtime.beforeDispatch?.();
    if (prior.worktreeId) managed = await resumeManaged(prior, executionId, runtime);
    else previous.claim(executionId);
    log.append({ role: 'user', content: launch.task, timestamp: Date.now() });
  } else {
    store.initialize();
    log = await newHistory(store.records, assignmentId, launch);
  }
  const data: RecordData = { assignmentId, executionId, ...(managed && { worktreeId: managed.worktreeId }),
    name: launch.name, sessionId, parent: identify(process.pid),
    cwd, checkout: current, model: launch.model, endpoint, thinking: launch.thinking, tools: launch.tools,
    state: 'starting', history: log.ref(), startedAt: Date.now(), events: [], quota: prior?.quota ?? { count: 0 } };
  const shellLease = launch.tools.includes('bash') ? reserveShell(store.record) : undefined;
  const interrupt = new AbortController();
  const stop = signal ? AbortSignal.any([signal, interrupt.signal]) : interrupt.signal;
  let stopRecorded = true;
  const recordStop = () => {
    data.stop = stop.reason === 'interrupted' ? 'interrupted' : 'cancelled';
    try { checkpoint('stopping'); }
    catch { stopRecorded = false; }
  };
  live.set(store.record, interrupt);
  stop.addEventListener('abort', recordStop, { once: true });
  try {
    if (stop.aborted) recordStop();
    return await supervise();
  } finally {
    stop.removeEventListener('abort', recordStop);
    live.delete(store.record);
  }

  function checkpoint(state: State, notification?: string) {
    data.state = data.stop && state !== 'uncertain' ? 'stopping' : state;
    data.history = log.ref();
    store.checkpoint(data, notification);
  }

  async function supervise(): Promise<Result> {
    const uncertain = () => {
      checkpoint('uncertain');
      return { ...executionIds(data), state: 'uncertain' } as const;
    };
    if (!stop.aborted) {
      try { runtime.beforeDispatch?.(); }
      catch { interrupt.abort('cancelled'); }
    }
    data.stage = 'pane creation';
    checkpoint('starting');
    if (stop.aborted) return store.finish(data);
    const pane = managed?.pane ?? await panes.create(cwd, launch.name).catch(() => undefined);
    if (!pane) return uncertain();
    data.pane = pane;
    data.stage = 'dispatch';
    checkpoint('starting');
    const exited = await withChannel(async (path, accept) => {
      data.shell = await panes.dispatch(pane, executionId, path, managed);
      data.stage = 'receipt';
      checkpoint('starting');
      runtime.onDispatched?.(executionIds(data));
      const client = await accept();
      const { send, receive } = channel(client);
      const child = receipt(await receive(), executionId, pane, cwd);
      data.stage = 'ownership';
      if (!await owns(pane, child, executionId)) return false;
      data.child = child;
      data.stage = 'readiness';
      checkpoint('starting');

      const run = async () => {
        await showAgent(pane, executionId, launch.name).catch(() => {});
        if (stop.aborted) return;
        send({ launch, model, apiKey, history, quota: data.quota, shellLease });
        const ready = await receive().catch(() => undefined);
        if (stop.aborted) return;
        if (ready !== 'ready' || !await owns(pane, child, executionId)) throw Error('NOT_READY');
        if (managed) verifyCheckout(managed);
        const verified = checkout(cwd);
        if (verified.directory !== current.directory || verified.git !== current.git) throw Error('CHECKOUT_CHANGED');
        if (stop.aborted) return;
        client.setTimeout(0);
        data.stage = 'execution';
        checkpoint('running');
        if (stop.aborted) return;
        send('start');
        if (onStarted) {
          void Promise.resolve().then(() => onStarted(executionIds(data))).catch(() => {});
        }
        for (;;) {
          const event = await receive().catch(() => undefined);
          if (!event || typeof event !== 'object' || !('kind' in event)) return;
          if (event.kind === 'checkpoint' && 'message' in event) {
            const m = event.message as Message;
            if (m.role !== 'assistant' && m.role !== 'toolResult') throw Error('INVALID_MESSAGE');
            log.append(m);
            let notification: string | undefined;
            if (m.role === 'assistant') {
              data.observedModel = `${m.provider}/${m.model}`;
              if (m.usage?.totalTokens > 0) {
                data.usage ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
                for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) data.usage[key] += m.usage[key];
              }
            } else if (m.toolName === 'agent_notify' && !m.isError) {
              const message = m.details && typeof m.details === 'object' && 'message' in m.details && m.details.message;
              if (typeof message !== 'string' || !message.trim() || message.length > 2048 || data.quota.count >= 5) refuse('INVALID_MESSAGE');
              notification = message;
              data.quota = { count: data.quota.count + 1, last: Date.now() };
            }
            checkpoint(data.state, notification);
            send('saved');
          } else {
            if ((event.kind === 'report' || event.kind === 'blocked') && 'report' in event && typeof event.report === 'string' && event.report.trim()) {
              data.blocked = event.kind === 'blocked';
              store.preserve(data, event.report);
            } else if (event.kind === 'failed' && 'code' in event && typeof event.code === 'string') {
              data.failure = event.code;
              data.denied = event.code !== 'PROVIDER_ERROR';
              checkpoint(data.state);
            }
            return;
          }
        }
      };
      const cancel = () => {
        if (data.stop === 'interrupted' && stopRecorded && data.events.some(event => event.type === 'execution.started')) {
          client.setTimeout(12_000);
          send('interrupt');
        } else client.destroy();
      };
      stop.addEventListener('abort', cancel, { once: true });
      const monitor = setInterval(() => {
        if (observe(child) !== 'alive') client.destroy();
      }, 1000);
      try {
        if (stop.aborted) cancel();
        else await run();
        if (!data.failure && (data.reportHash || data.stop)) data.stage = 'exit';
        return await confirmExit(child, client) && stopRecorded;
      } finally {
        clearInterval(monitor);
        stop.removeEventListener('abort', cancel);
      }
    }).catch(() => false);
    if (!exited || !data.shell) return uncertain();
    await releaseAgent(pane, executionId).catch(() => {});
    if (shellLease && !shellReleased(shellLease)) {
      data.stage = 'shell release';
      return uncertain();
    }
    stop.removeEventListener('abort', recordStop);
    const result = store.finish(data);
    if (data.cleanupPending && await panes.close(pane, data.shell).catch(() => false)) {
      data.cleanupPending = false;
      store.checkpoint(data);
    }
    return result;
  }
}
