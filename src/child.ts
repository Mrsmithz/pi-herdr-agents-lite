import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { runAgentLoop, type AgentContext, type AgentEvent, type AgentMessage } from '@earendil-works/pi-agent-core';
import type { Message } from '@earendil-works/pi-ai';
import { communications, type Quota } from './communication.ts';
import { parseLaunch, type LaunchRequest } from './launch.ts';
import { pinTransport, supportedModel, type ChildModel } from './transport.ts';

type ToolName = LaunchRequest['tools'][number];
type ChildTools = NonNullable<AgentContext['tools']>;

export interface ChildRuntime {
  cwd: string;
  model: ChildModel;
  apiKey: string;
  fetch: typeof globalThis.fetch;
  history?: Message[];
  communication?: Quota;
  observe?(event: AgentEvent): void;
  checkpoint?(message: Message): Promise<void>;
  createTool(name: ToolName, cwd: string): ChildTools[number] | undefined;
}

export type ChildResult =
  | { kind: 'report'; report: string }
  | { kind: 'blocked'; report: string }
  | { kind: 'aborted' }
  | { kind: 'failed'; code: 'PROVIDER_ERROR' | 'MISSING_REPORT' | 'TOOL_DENIED' | 'REQUEST_POLICY' };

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
  if (!supportedModel(model) || launch.model !== `${model.provider}/${model.id}`) {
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
  return (signal?: AbortSignal) => execute(launch, tools, pinned, runtime, signal);
}

async function execute(launch: LaunchRequest, tools: ChildTools, pinned: ReturnType<typeof pinTransport>, runtime: ChildRuntime, signal?: AbortSignal): Promise<ChildResult> {
  if (signal?.aborted) return { kind: 'aborted' };
  const { thinking } = launch;
  const contact = runtime.communication && communications(runtime.communication);
  if (contact) tools = [...tools, ...contact.tools];
  const allowed = new Set(tools.map(tool => tool.name));
  const timestamp = Date.now();
  const prompts: AgentMessage[] = [];
  if (launch.instructions) prompts.push({ role: 'system', content: launch.instructions, timestamp });
  prompts.push({ role: 'user', content: launch.task, timestamp });
  const messages = await runAgentLoop(prompts, { messages: runtime.history ?? [], tools }, {
    model: pinned.model,
    reasoning: thinking === 'off' ? undefined : thinking,
    convertToLlm: items => items.filter(m =>
      m.role === 'system' || m.role === 'user' || m.role === 'assistant' || m.role === 'toolResult'),
    beforeToolCall: async ({ toolCall }) => {
      if (contact?.question) return { block: true, terminate: true, reason: 'BLOCKED' };
      if (!allowed.has(toolCall.name)) return { block: true, terminate: true, reason: 'TOOL_DENIED' };
      return undefined;
    },
    finishTurn: ({ toolResults }) => {
      if (contact?.question || signal?.aborted || toolResults.some(result => !allowed.has(result.toolName))) return { action: 'end' };
      return undefined;
    },
  }, async event => {
    runtime.observe?.(event);
    if (event.type !== 'message_end' || !runtime.checkpoint) return;
    const message = event.message;
    if (message.role === 'toolResult' || (message.role === 'assistant' &&
        message.stopReason !== 'error' && message.stopReason !== 'aborted')) {
      await runtime.checkpoint(message);
    }
  }, signal, pinned.stream);
  if (pinned.denied) return { kind: 'failed', code: 'REQUEST_POLICY' };
  const last = messages.at(-1);
  if (signal?.aborted || (last?.role === 'assistant' && last.stopReason === 'aborted')) return { kind: 'aborted' };
  if (messages.some(message => message.role === 'toolResult' && !allowed.has(message.toolName))) {
    return { kind: 'failed', code: 'TOOL_DENIED' };
  }
  if (contact?.question) return { kind: 'blocked', report: contact.question };
  if (last?.role !== 'assistant' || last.stopReason !== 'stop') return { kind: 'failed', code: 'PROVIDER_ERROR' };
  const report = last.content.filter(part => part.type === 'text').map(part => part.text).join('');
  return report.trim() ? { kind: 'report', report } : { kind: 'failed', code: 'MISSING_REPORT' };
}
