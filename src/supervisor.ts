import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { Message } from '@earendil-works/pi-ai';
import { channel, withChannel } from './channel.ts';
import { directory, prepareChild, type ChildRuntime } from './child.ts';
import { executionIds, files, live, refuse, type Execution, type RecordData, type Result, type State } from './execution.ts';
import { checkout, digest, newHistory, reopenHistory } from './history.ts';
import { identify, observe, type Identity } from './identity.ts';
import { parseLaunch, parseResume, type LaunchRequest } from './launch.ts';
import { LegacyPanes, owns, type Pane } from './legacy.ts';
import { paneTools } from './pane-tools.ts';
import { createManaged, resumeManaged, verifyCheckout, type Managed, type RepositoryAccess } from './worktrees.ts';

export { interruptPane, recoverPane } from './execution.ts';
export { listWorktrees, removeWorktree } from './worktrees.ts';

export interface PaneRuntime extends Pick<ChildRuntime, 'cwd' | 'model' | 'apiKey'>, RepositoryAccess {
  panes: LegacyPanes;
  allowedTools?: readonly LaunchRequest['tools'][number][];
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
    if (state === 'uncertain') return observe(child) === 'exited';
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
        if (!launch.tools.some(name => name === part.name)) refuse('NOT_RESUMABLE');
        pending.add(part.id);
      }
    } else if (m.role === 'toolResult') pending.delete(m.toolCallId);
  }
  if (pending.size) refuse('UNCONFIRMED_TOOL');
}

async function start(launch: LaunchRequest, runtime: PaneRuntime, signal?: AbortSignal, prior?: RecordData): Promise<Result> {
  const { sessionId, panes, apiKey, allowedTools, onStarted } = runtime;
  if (allowedTools && launch.tools.some(tool => !allowedTools.includes(tool))) refuse('TOOL_DENIED');
  if (!sessionId.trim() || process.platform !== 'linux') throw Error('INVALID_HOST');
  const source = directory(runtime.cwd, launch.cwd);
  const { worktree } = launch;
  delete launch.worktree;
  launch.cwd = source;
  const model = structuredClone(runtime.model);
  const endpoint = digest(model.baseUrl);
  prepareChild(launch, { cwd: source, model, apiKey, fetch, createTool: await paneTools(launch.tools) });
  signal?.throwIfAborted();
  const assignmentId = prior?.assignmentId ?? randomUUID();
  const executionId = randomUUID();
  const store = files(executionId);
  let managed: Managed | undefined;
  if (worktree) managed = await createManaged(worktree, source, { assignmentId, executionId }, runtime);
  const cwd = managed?.path ?? source;
  launch.cwd = cwd;
  const current = checkout(cwd);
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
    state: 'starting', history: log.ref() };
  const interrupt = new AbortController();
  const stop = signal ? AbortSignal.any([signal, interrupt.signal]) : interrupt.signal;
  live.set(store.record, interrupt);
  try {
    return await supervise();
  } finally {
    live.delete(store.record);
  }

  function checkpoint(state: State) {
    data.state = state;
    data.history = log.ref();
    store.checkpoint(data);
  }

  async function supervise(): Promise<Result> {
    const uncertain = () => {
      checkpoint('uncertain');
      return { ...executionIds(data), state: 'uncertain' } as const;
    };
    checkpoint('starting');
    const pane = managed?.pane ?? await panes.create(cwd).catch(() => undefined);
    if (!pane) return uncertain();
    data.pane = pane;
    checkpoint('starting');
    const exited = await withChannel(async (path, accept) => {
      data.shell = await panes.dispatch(pane, executionId, path, managed);
      const client = await accept();
      const { send, receive } = channel(client);
      const child = receipt(await receive(), executionId, pane, cwd);
      if (!await owns(pane, child, executionId)) return false;
      data.child = child;
      checkpoint('starting');

      const run = async () => {
        send({ launch, model, apiKey, history });
        const ready = await receive().catch(() => undefined);
        if (stop.aborted) return;
        if (ready !== 'ready' || !await owns(pane, child, executionId)) throw Error('NOT_READY');
        if (managed) verifyCheckout(managed);
        const verified = checkout(cwd);
        if (verified.directory !== current.directory || verified.git !== current.git) throw Error('CHECKOUT_CHANGED');
        if (stop.aborted) return;
        client.setTimeout(0);
        checkpoint('running');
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
            checkpoint(data.state);
            send('saved');
          } else {
            if (event.kind === 'report' && 'report' in event && typeof event.report === 'string' && event.report.trim()) {
              store.preserve(data, event.report);
            } else if (event.kind === 'failed' && 'code' in event && event.code !== 'PROVIDER_ERROR') {
              data.denied = true;
              checkpoint(data.state);
            }
            return;
          }
        }
      };
      let stopRecorded = true;
      const cancel = () => {
        data.stop = interrupt.signal.aborted ? 'interrupted' : 'cancelled';
        try {
          checkpoint('stopping');
        } catch {
          stopRecorded = false;
        }
        if (data.stop === 'interrupted' && stopRecorded) {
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
        return await confirmExit(child, client) && stopRecorded;
      } finally {
        clearInterval(monitor);
        stop.removeEventListener('abort', cancel);
      }
    }).catch(() => false);
    if (!exited || !data.shell) return uncertain();
    const result = store.finish(data);
    if (!managed && result.outcome !== 'failed') await panes.close(pane, data.shell).catch(() => {});
    return result;
  }
}
