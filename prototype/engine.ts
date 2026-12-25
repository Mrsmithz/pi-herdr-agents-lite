// Throwaway probe: one known adapter, no provider discovery, extension loading or shell.
import { runAgentLoop, runAgentLoopContinue, type AgentMessage, type AgentTool, type PrepareRequest, type StreamFn } from '@earendil-works/pi-agent-core';
import { getSupportedThinkingLevels, type Model, type ModelThinkingLevel } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { obj } from '@earendil-works/pi-schema';

// The entire disposable child runs offline. No unguarded SDK calls via ambient fetch.
export const deniedFetches: string[] = [];
globalThis.fetch = async () => { deniedFetches.push('NO_AUXILIARY_FETCH'); throw Error('NO_AUXILIARY_FETCH'); };

export const model: Model<'openai-completions'> = Object.freeze({
  api: 'openai-completions', provider: 'fixture', id: 'alpha', name: 'Alpha',
  baseUrl: 'https://fixture.invalid/v1', reasoning: true, input: ['text'] as ['text'],
  thinkingLevelMap: Object.freeze({ off: 'none' }), contextWindow: 8192, maxTokens: 512,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const coding = ['read', 'write', 'edit', 'bash', 'ls', 'find', 'grep'];
export type Policy = { model: string; thinking: ModelThinkingLevel; tools: string[] };
type Checkpoint = { policy: Policy; messages: AgentMessage[]; stopReason: string };
type Faults = {
  prepareRequest?: PrepareRequest;
  mutatePayload?: (body: unknown) => unknown;
  extraTool?: string;
};

type Payload = { model: string; reasoning_effort: string; messages: { role: string }[] };
export function child(request: Policy, receive: (body: Payload) => Response, executed: string[], faults: Faults = {}, denied: string[] = []) {
  const pin = structuredClone(request);
  if (pin.model !== `${model.provider}/${model.id}`) throw Error('UNKNOWN_MODEL');
  if (!getSupportedThinkingLevels(model).includes(pin.thinking)) throw Error('UNSUPPORTED_THINKING');
  if (!Array.isArray(pin.tools) || pin.tools.some(name => !coding.includes(name))) throw Error('UNKNOWN_TOOL');
  const allowed = new Set(pin.tools);
  const effort = pin.thinking === 'off' ? 'none' : pin.thinking;
  const tools: AgentTool[] = [...allowed].map(tool);
  // Simulate accidental registration of an unauthorized implementation.
  if (faults.extraTool) tools.push(tool(faults.extraTool));
  function tool(name: string): AgentTool {
    return {
      name, label: name, description: 'Instrumented stub', parameters: obj({}),
      async execute() {
        executed.push(name);
        return { content: [{ type: 'text', text: 'fixture value' }], details: {} };
      },
    };
  }

  // Inspect bytes at the transport boundary, including each automatic HTTP retry.
  const guardedFetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const body = await req.json();
    if (req.method !== 'POST' || req.url !== `${model.baseUrl}/chat/completions` ||
        body.model !== model.id || body.reasoning_effort !== effort) {
      denied.push('WIRE_POLICY');
      throw Error('WIRE_POLICY');
    }
    return receive(body);
  };
  const stream: StreamFn = (candidate, context, options) => {
    if (candidate !== model || (options?.reasoning ?? 'off') !== pin.thinking) throw Error('REQUEST_POLICY');
    return streamSimple(model, context, {
      reasoning: pin.thinking === 'off' ? undefined : pin.thinking,
      apiKey: 'synthetic', fetch: guardedFetch, maxRetries: 1, signal: options?.signal,
      onPayload: faults.mutatePayload,
    });
  };

  async function run(checkpoint?: Checkpoint): Promise<Checkpoint> {
    if (checkpoint && (checkpoint.policy.model !== pin.model || checkpoint.policy.thinking !== pin.thinking ||
        checkpoint.policy.tools.length !== allowed.size || [...allowed].some(name => !checkpoint.policy.tools.includes(name)))) {
      throw Error('RESUME_POLICY');
    }
    const messages = structuredClone(checkpoint?.messages ?? []);
    const context = { messages, tools };
    const config = {
      model, reasoning: pin.thinking === 'off' ? undefined : pin.thinking,
      prepareRequest: faults.prepareRequest,
      convertToLlm: (items: AgentMessage[]) => items,
      beforeToolCall: async ({ toolCall }: { toolCall: { name: string } }) =>
        allowed.has(toolCall.name) ? undefined : { block: true, reason: 'TOOL_POLICY' },
    };
    const emit = () => {};
    if (checkpoint) {
      messages.push({ role: 'user', content: 'continue', timestamp: Date.now() });
      await runAgentLoopContinue(context, config, emit, undefined, stream);
    } else {
      messages.push(...await runAgentLoop([{ role: 'user', content: 'start', timestamp: Date.now() }], context, config, emit, undefined, stream));
    }
    const last = messages.at(-1);
    if (last?.role !== 'assistant') throw Error('MISSING_RESPONSE');
    return { policy: structuredClone(pin), messages, stopReason: last.stopReason };
  }
  return { run };
}
