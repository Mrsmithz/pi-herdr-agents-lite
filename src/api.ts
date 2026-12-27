import { existsSync, writeFileSync } from 'node:fs';
import { eventAt, executionIds, files, interruptPane, listeners, recordsFor, recoverPane, refuse, validId,
  type Execution, type ExecutionEvent, type RecordData, type Stop } from './execution.ts';
import { LaunchError, parseLaunch, parseResume, ToolDenied, type LaunchRequest } from './launch.ts';
import { supportedPlatform } from './identity.ts';
import { HerdrUnavailable } from './legacy.ts';
import { supportedApis, inspectModel } from './transport.ts';
import { diagnostic, health } from './diagnostics.ts';
import type { Model } from '@earendil-works/pi-ai';
import type { PaneRuntime } from './supervisor.ts';
import { listWorktrees, removeWorktree, type RepositoryAccess } from './worktrees.ts';

export type { ExecutionEvent };
export type Launch = Omit<LaunchRequest, 'worktree'> & { worktree?: { branch: string; base?: string } };
export type HostOptions = RepositoryAccess & {
  cwd: string;
  resolve(model: string): Promise<Pick<PaneRuntime, 'panes' | 'model' | 'apiKey' | 'allowedTools'>>;
  authorizeRemoval?: Parameters<typeof removeWorktree>[1]['authorizeRemoval'];
  isCurrent?(): boolean;
  findModel?(selector: string): Model<string> | undefined;
  activeTools?(): string[];
};
export type Requirements = { apiVersion: number; requires?: readonly string[] };
const features = ['modelPinning', 'thinkingEnforcement', 'worktrees', 'resume', 'notifications'] as const;

export function errorDetails(error: unknown) {
  if (error instanceof LaunchError || error instanceof HerdrUnavailable || error instanceof ToolDenied) {
    return { code: error.code, message: error.message };
  }
  const value = error instanceof Error && 'code' in error ? error.code : error instanceof Error ? error.message : '';
  const code = typeof value === 'string' && /^[A-Z]+(?:_[A-Z]+)+$/.test(value) ? value : 'EXECUTION_FAILED';
  const words = code.toLowerCase().replaceAll('_', ' ');
  return { code, message: `${words[0]!.toUpperCase()}${words.slice(1)}.` };
}

function metadata(record: RecordData) {
  const { name, model, thinking, state, startedAt } = record;
  return { ...executionIds(record), name, model, thinking, state, startedAt };
}

function page(record: RecordData, offset: number, limit: number) {
  const current = recoverPane(record.executionId, record);
  const base = metadata(record);
  if (current.state === 'uncertain') return { ...base, state: current.state, error: { code: 'EXECUTION_UNCERTAIN', ...diagnostic(record) } };
  if (current.state !== 'finished') return { ...base, state: current.state };
  const { startedAt, finishedAt, observedModel, usage, failure } = files(record.executionId).load(record.sessionId);
  const result = { ...base, state: current.state, observedModel, usage,
    durationMs: finishedAt && startedAt ? Math.max(0, finishedAt - startedAt) : undefined };
  if (current.outcome === 'failed') return { ...result, outcome: current.outcome, error: { ...errorDetails(Error(failure ?? 'EXECUTION_FAILED')), ...diagnostic(record) } };
  if (!('report' in current)) return { ...result, outcome: current.outcome };
  const { report } = current;
  const end = Math.min(report.length, offset + limit);
  return { ...result, outcome: current.outcome, report: report.slice(offset, end), offset, length: report.length,
    ...(end < report.length && { nextOffset: end }) };
}

export function createHost(options: HostOptions, requirements: Requirements = { apiVersion: 1 }) {
  if (requirements.apiVersion !== 1) refuse('UNSUPPORTED_API_VERSION');
  const supported = supportedPlatform() ? features : [];
  if (requirements.requires !== undefined && (!Array.isArray(requirements.requires) ||
      requirements.requires.some(name => !supported.some(feature => feature === name)))) refuse('UNSUPPORTED_CAPABILITY');
  const { sessionId, cwd, trustedRepository, resolve, authorizeRemoval, isCurrent } = options;
  const access = { sessionId, trustedRepository };
  const current = () => {
    if (!sessionId.trim() || (isCurrent && !isCurrent())) refuse('SESSION_MISMATCH');
  };
  function load(executionId: string) {
    current();
    return files(executionId).load(sessionId);
  }
  async function start(request: LaunchRequest | { executionId: string; message?: string }) {
    current();
    if (!supportedPlatform()) refuse('UNSUPPORTED_PLATFORM');
    const target = 'executionId' in request ? load(request.executionId) : request;
    const { runPane, resumePane } = await import('./supervisor.ts');
    const resolved = await resolve(target.model);
    current();
    const dispatch = Promise.withResolvers<Execution>();
    const runtime = { ...resolved, ...access, cwd, beforeDispatch: current, onDispatched: dispatch.resolve };
    const run = 'executionId' in request ? resumePane(request, runtime) : runPane(request, runtime);
    return Promise.race([
      dispatch.promise.then(ids => ({ ...ids, name: target.name, state: 'starting' as const })),
      run.then(result => ({ ...executionIds(result), name: target.name, state: result.state })),
    ]);
  }
  function stop(executionId: string, reason: Stop) {
    const data = load(executionId);
    interruptPane(executionId, access, reason);
    return { ...metadata(data), state: 'stopping' as const };
  }
  return {
    apiVersion: 1 as const,
    capabilities: () => ({ apiVersion: 1 as const, backend: 'legacy-herdr', platform: process.platform,
      features: [...supported], apis: [...supportedApis] }),
    inspectModel(selector: string) {
      current();
      const model = options.findModel?.(selector);
      if (!model || `${model.provider}/${model.id}` !== selector) return { error: 'MODEL_UNAVAILABLE', thinking: [] };
      return inspectModel(model);
    },
    async health() {
      current();
      const result = await health(cwd, options.activeTools?.() ?? []);
      current();
      return result;
    },
    async launch(request: Launch) { return start(parseLaunch(request)); },
    async resume(request: { executionId: string; message?: string }) {
      const { executionId, message } = parseResume(request);
      return start(message === undefined ? { executionId } : { executionId, message });
    },
    list({ includeFinished = false, assignmentId }: { includeFinished?: boolean; assignmentId?: string } = {}) {
      current();
      if (typeof includeFinished !== 'boolean' || (assignmentId !== undefined && !validId(assignmentId))) refuse('INVALID_FILTER');
      return recordsFor(sessionId).filter(r => !assignmentId || r.assignmentId === assignmentId).map(r => {
        const state = r.state === 'finished' ? r.state : recoverPane(r.executionId, access).state;
        return { ...metadata(r), state };
      }).filter(r => includeFinished || r.state !== 'finished');
    },
    interrupt: (id: string) => stop(id, 'interrupted'),
    cancel: (id: string) => stop(id, 'cancelled'),
    result(executionId: string, { offset = 0, limit = 4096 } = {}) {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 16384) refuse('INVALID_PAGE');
      return page(load(executionId), offset, limit);
    },
    listWorktrees() { current(); return listWorktrees(access); },
    async removeWorktree(worktreeId: string) {
      current();
      await removeWorktree(worktreeId, { ...access, async authorizeRemoval(target) {
        const approved = await authorizeRemoval?.(target);
        current();
        return approved === true;
      } });
      return { worktreeId, removed: true };
    },
    subscribe(handler: (event: ExecutionEvent) => void) {
      current();
      const listener = (owner: string, event: ExecutionEvent) => {
        if (owner === sessionId && (!isCurrent || isCurrent())) handler(event);
      };
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type Host = ReturnType<typeof createHost>;

export function connectDelivery(host: Host, sessionId: string,
  send: (event: ExecutionEvent, body: unknown, acknowledge: () => void) => void,
  warn: (code: string) => void, onInitial?: (active: ReturnType<Host['list']>) => void) {
  const seen = new Set<string>();
  function deliver(event: ExecutionEvent) {
    if (event.type !== 'execution.notification' && event.type !== 'execution.finished' && event.state !== 'uncertain') return;
    const receipt = `${files(event.executionId).record}.${event.sequence}.${event.state}.ack`;
    if (seen.has(receipt) || existsSync(receipt)) return;
    try {
      const body = event.type === 'execution.notification' ? { message: event.message } : host.result(event.executionId, { limit: 1024 });
      seen.add(receipt);
      send(event, body, () => {
        try { writeFileSync(receipt, '', { mode: 0o600, flag: 'wx' }); }
        catch { if (!existsSync(receipt)) warn('ACKNOWLEDGEMENT_FAILED'); }
      });
    } catch {
      warn('DELIVERY_FAILED');
    }
  }
  const initial = host.list({ includeFinished: true });
  onInitial?.(initial.filter(item => item.state !== 'finished'));
  for (const item of initial) {
    try {
      const saved = files(item.executionId).load(sessionId);
      for (let i = 0; i < saved.events.length; i++) deliver(eventAt(saved, i));
      if (item.state === 'uncertain' && saved.state !== 'uncertain') {
        deliver({ ...executionIds(item), name: item.name, type: 'execution.state_changed', state: 'uncertain', sequence: saved.events.length + 1 });
      }
    } catch { warn('RECOVERY_FAILED'); }
  }
  return host.subscribe(deliver);
}
