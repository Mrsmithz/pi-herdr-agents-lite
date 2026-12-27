import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Quota } from './communication.ts';
import { digest, type checkout, type HistoryRef } from './history.ts';
import { observe, type Identity } from './identity.ts';
import type { LaunchRequest } from './launch.ts';
import type { Pane } from './legacy.ts';
import { shellReleased } from './shell-lease.ts';

export type Execution = { executionId: string; assignmentId: string; worktreeId?: string };

export function executionIds({ executionId, assignmentId, worktreeId }: Execution): Execution {
  return worktreeId ? { executionId, assignmentId, worktreeId } : { executionId, assignmentId };
}
export type Finished = Execution & { state: 'finished' } & (
  | { outcome: 'completed' | 'blocked'; report: string }
  | { outcome: 'interrupted' | 'cancelled' | 'failed' }
);
export type State = 'starting' | 'running' | 'stopping' | 'uncertain' | 'finished';
export type Result = Finished | (Execution & { state: 'uncertain' });
export type Stop = 'interrupted' | 'cancelled';
export type EventEntry = { state: State; type: 'execution.started' | 'execution.state_changed' | 'execution.finished' }
  | { state: State; type: 'execution.notification'; message: string };
export type ExecutionEvent = Execution & EventEntry & { name: string; sequence: number };
export type RecordData = Execution & Pick<LaunchRequest, 'name' | 'model' | 'thinking' | 'tools'> & {
  sessionId: string;
  cwd: string;
  checkout: ReturnType<typeof checkout>;
  endpoint: string;
  parent: Identity;
  pane?: Pane;
  child?: Identity;
  shell?: Identity;
  state: State;
  startedAt: number;
  finishedAt?: number;
  events: EventEntry[];
  quota: Quota;
  blocked?: boolean;
  failure?: string;
  stage?: 'pane creation' | 'dispatch' | 'receipt' | 'ownership' | 'readiness' | 'execution' | 'exit' | 'shell release';
  cleanupPending?: boolean;
  observedModel?: string;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  stop?: Stop;
  history: HistoryRef;
  reportHash?: string;
  resultHash?: string;
  denied?: boolean;
};

export function refuse(code: string): never {
  throw Object.assign(Error(code), { code });
}

export function save(path: string, data: unknown) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}

export function validId(id: string) {
  return typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
}

export function storageRoot() {
  return join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'pi-herdr-agents-lite');
}

export function recordsFor(sessionId: string) {
  const dir = join(storageRoot(), 'executions');
  const records: RecordData[] = [];
  if (!existsSync(dir)) return records;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json') || !validId(name.slice(0, -5))) continue;
    try {
      records.push(files(name.slice(0, -5)).load(sessionId));
    } catch {
      // Never expose another session's records or trust a damaged ownership field.
    }
  }
  return records.sort((a, b) => a.startedAt - b.startedAt);
}

export function eventAt(data: RecordData, index: number): ExecutionEvent {
  return { ...executionIds(data), name: data.name, sequence: index + 1, ...data.events[index]! };
}

export function files(executionId: string) {
  if (!validId(executionId)) refuse('INVALID_EXECUTION_ID');
  const root = storageRoot();
  const records = join(root, 'executions');
  const results = join(root, 'results');
  const record = join(records, `${executionId}.json`);
  const result = join(results, `${executionId}.json`);
  const report = join(results, `${executionId}.report.json`);
  const next = join(records, `${executionId}.next`);
  function checkpoint(data: RecordData, notification?: string) {
    const { state, events } = data;
    const before = events.length;
    if (events.at(-1)?.state !== state) {
      events.push({ state, type: state === 'running' ? 'execution.started' :
        state === 'finished' ? 'execution.finished' : 'execution.state_changed' });
    }
    if (notification) events.push({ state, type: 'execution.notification', message: notification });
    save(record, { ...data, checksum: digest(JSON.stringify(data)) });
    for (let i = before; i < events.length; i++) {
      for (const listener of listeners) {
        try { listener(data.sessionId, eventAt(data, i)); } catch { /* Delivery cannot stop supervision. */ }
      }
    }
  }
  return {
    records, record, checkpoint,
    initialize() {
      for (const dir of [records, results]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    },
    load(sessionId: string): RecordData {
      if (!existsSync(record)) refuse('EXECUTION_NOT_FOUND');
      let data;
      try {
        const { checksum, ...fields } = JSON.parse(readFileSync(record, 'utf8'));
        if (fields.executionId !== executionId || checksum !== digest(JSON.stringify(fields))) refuse('INVALID_CHECKPOINT');
        data = fields;
        data.events ??= [];
        data.quota ??= { count: 0 };
      } catch {
        refuse('INVALID_CHECKPOINT');
      }
      if (!sessionId || data.sessionId !== sessionId) refuse('SESSION_MISMATCH');
      return data;
    },
    assertLatest() {
      if (existsSync(next)) refuse('SUPERSEDED');
    },
    claim(successor: string) {
      try {
        writeFileSync(next, successor, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') refuse('SUPERSEDED');
        throw error;
      }
    },
    preserve(data: RecordData, text: string) {
      save(report, { assignmentId: data.assignmentId, executionId, report: text });
      data.reportHash = digest(text);
      checkpoint(data);
    },
    finish(data: RecordData): Finished {
      const base = { ...executionIds(data), state: 'finished' } as const;
      let final: Finished;
      if (data.stop) final = { ...base, outcome: data.stop };
      else if (data.reportHash && !data.denied) {
        const saved = JSON.parse(readFileSync(report, 'utf8'));
        if (saved.executionId !== executionId || saved.assignmentId !== data.assignmentId ||
            digest(saved.report) !== data.reportHash) refuse('INVALID_REPORT');
        final = { ...base, outcome: data.blocked ? 'blocked' : 'completed', report: saved.report };
      } else final = { ...base, outcome: 'failed' };
      save(result, final);
      data.cleanupPending = !!(data.pane && data.shell && !data.worktreeId && final.outcome !== 'failed');
      data.resultHash = digest(JSON.stringify(final));
      data.state = 'finished';
      data.finishedAt = Date.now();
      checkpoint(data);
      return final;
    },
    result(data: RecordData): Finished {
      if (data.state !== 'finished') refuse('NOT_FINISHED');
      if (!existsSync(result)) refuse('INVALID_RESULT');
      const raw = readFileSync(result, 'utf8');
      if (digest(raw) !== data.resultHash) refuse('INVALID_RESULT');
      return JSON.parse(raw);
    },
  };
}

// Keep live sockets under their original supervisor across extension module reloads.
const key = Symbol.for('pi-herdr-agents-lite.v1.live');
const eventKey = Symbol.for('pi-herdr-agents-lite.v1.events');
type Listener = (sessionId: string, event: ExecutionEvent) => void;
const registry = globalThis as typeof globalThis & { [key]?: Map<string, AbortController>; [eventKey]?: Set<Listener> };
export const listeners = registry[eventKey] ??= new Set<Listener>();
export const live = registry[key] ??= new Map<string, AbortController>();

export function interruptPane(executionId: string, session: { sessionId: string }, reason: Stop = 'interrupted') {
  const store = files(executionId);
  const data = store.load(session.sessionId);
  const controller = live.get(store.record);
  if (!controller || controller.signal.aborted || !['running', 'starting'].includes(data.state)) refuse('NOT_RUNNING');
  controller.abort(reason);
}

export function recoverPane(executionId: string, session: { sessionId: string }): Finished | (Execution & { state: Exclude<State, 'finished'> }) {
  const store = files(executionId);
  const data = store.load(session.sessionId);
  if (data.state === 'finished') return store.result(data);
  const ids = executionIds(data);
  if (live.has(store.record)) {
    if (data.child && observe(data.child) === 'uncertain') return { ...ids, state: 'uncertain' };
    return { ...ids, state: data.state };
  }
  const released = data.state === 'uncertain' || observe(data.parent) === 'exited';
  if (!released || !data.child || observe(data.child) !== 'exited' ||
      (data.tools.includes('bash') && !shellReleased(`${store.record}.shell`))) {
    return { ...ids, state: 'uncertain' };
  }
  return store.finish(data);
}
