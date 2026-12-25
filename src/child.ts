import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { runAgentLoop, type AgentContext, type AgentMessage } from '@earendil-works/pi-agent-core';
import type { Model } from '@earendil-works/pi-ai';
import { parseLaunch, type LaunchRequest } from './launch.ts';
import { pinTransport } from './transport.ts';

type ToolName = LaunchRequest['tools'][number];
type ChildTools = NonNullable<AgentContext['tools']>;

export interface ChildRuntime {
  cwd: string;
  model: Model<'openai-completions'>;
  apiKey: string;
  fetch: typeof globalThis.fetch;
  createTool(name: ToolName, cwd: string): ChildTools[number] | undefined;
}

export type ChildResult =
  | { kind: 'report'; report: string }
  | { kind: 'aborted' }
  | { kind: 'failed'; code: 'PROVIDER_ERROR' | 'MISSING_REPORT' | 'TOOL_DENIED' };

export class ChildError extends Error {
  readonly code: 'UNSUPPORTED_WORKTREE' | 'MODEL_MISMATCH' | 'INVALID_CWD' | 'TOOL_UNAVAILABLE';

  constructor(code: ChildError['code']) {
    super(code);
    this.code = code;
  }
}

export function directory(parent: string, cwd?: string) {
  try {
    const path = realpathSync(resolve(parent, cwd ?? '.'));
    if (statSync(path).isDirectory()) return path;
  } catch {
    throw new ChildError('INVALID_CWD');
  }
  throw new ChildError('INVALID_CWD');
}

export async function runChild(input: unknown, runtime: ChildRuntime, signal?: AbortSignal): Promise<ChildResult> {
  return prepareChild(input, runtime)(signal);
}

export function prepareChild(input: unknown, runtime: ChildRuntime) {
  const launch = parseLaunch(input);
  if (launch.worktree) throw new ChildError('UNSUPPORTED_WORKTREE');
  const { model, apiKey, fetch } = runtime;
  if (model.api !== 'openai-completions' || launch.model !== `${model.provider}/${model.id}`) {
    throw new ChildError('MODEL_MISMATCH');
  }
  const { thinking } = launch;
  const pinned = pinTransport({ model, apiKey, fetch, thinking });
  const cwd = directory(runtime.cwd, launch.cwd);
  const tools = launch.tools.map(name => {
    const tool = runtime.createTool(name, cwd);
    if (!tool || tool.name !== name) throw new ChildError('TOOL_UNAVAILABLE');
    return tool;
  });
  return (signal?: AbortSignal) => execute(launch, tools, pinned, signal);
}

async function execute(launch: LaunchRequest, tools: ChildTools, pinned: ReturnType<typeof pinTransport>, signal?: AbortSignal): Promise<ChildResult> {
  if (signal?.aborted) return { kind: 'aborted' };
  const { thinking } = launch;
  const allowed = new Set<string>(launch.tools);
  const timestamp = Date.now();
  const prompts: AgentMessage[] = [];
  if (launch.instructions) prompts.push({ role: 'system', content: launch.instructions, timestamp });
  prompts.push({ role: 'user', content: launch.task, timestamp });
  const messages = await runAgentLoop(prompts, { messages: [], tools }, {
    model: pinned.model,
    reasoning: thinking === 'off' ? undefined : thinking,
    convertToLlm: items => items.filter(m =>
      m.role === 'system' || m.role === 'user' || m.role === 'assistant' || m.role === 'toolResult'),
    beforeToolCall: async ({ toolCall }) => {
      if (!allowed.has(toolCall.name)) return { block: true, terminate: true, reason: 'TOOL_DENIED' };
    },
    finishTurn: ({ toolResults }) => {
      if (toolResults.some(result => !allowed.has(result.toolName))) return { action: 'end' };
    },
  }, () => {}, signal, pinned.stream);
  const last = messages.at(-1);
  if (signal?.aborted || (last?.role === 'assistant' && last.stopReason === 'aborted')) return { kind: 'aborted' };
  if (messages.some(message => message.role === 'toolResult' && !allowed.has(message.toolName))) {
    return { kind: 'failed', code: 'TOOL_DENIED' };
  }
  if (last?.role !== 'assistant' || last.stopReason !== 'stop') return { kind: 'failed', code: 'PROVIDER_ERROR' };
  const report = last.content.filter(part => part.type === 'text').map(part => part.text).join('');
  return report.trim() ? { kind: 'report', report } : { kind: 'failed', code: 'MISSING_REPORT' };
}
