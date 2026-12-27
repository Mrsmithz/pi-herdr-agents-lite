import { zstdDecompressSync } from 'node:zlib';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { getSupportedThinkingLevels, type Model, type ModelThinkingLevel } from '@earendil-works/pi-ai';

export const supportedApis = ['openai-completions', 'openai-codex-responses', 'openai-responses', 'anthropic-messages'] as const;
type ChildApi = typeof supportedApis[number];
export type ChildModel = { [Api in ChildApi]: Model<Api> }[ChildApi];

export function supportedModel(model: Model<string>): model is ChildModel {
  return supportedApis.some(api => model.api === api);
}

export class TransportError extends Error {
  readonly code: 'UNSUPPORTED_THINKING' | 'MISSING_AUTH' | 'INVALID_ENDPOINT' | 'REQUEST_POLICY';

  constructor(code: TransportError['code']) {
    super(code);
    this.name = 'TransportError';
    this.code = code;
  }
}

function freezeSnapshot<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) freezeSnapshot(nested);
  }
  return value;
}

function requestEndpoint({ api, baseUrl }: ChildModel): string {
  if (!/^https:\/\/[^/?#\\@\s]+(?:\/[^?#\\\s]*)?$/i.test(baseUrl)) {
    throw new TransportError('INVALID_ENDPOINT');
  }
  const base = baseUrl.replace(/\/+$/, '');
  const path = api === 'openai-completions' ? '/chat/completions'
    : api === 'anthropic-messages' ? '/v1/messages?beta=true'
    : api === 'openai-responses' ? '/responses'
    : base.endsWith('/codex/responses') ? '' : base.endsWith('/codex') ? '/responses' : '/codex/responses';
  const endpoint = URL.parse(base + path);
  if (!endpoint) throw new TransportError('INVALID_ENDPOINT');
  return endpoint.href;
}

function wireEffort(model: ChildModel, thinking: ModelThinkingLevel): string | undefined {
  if (!getSupportedThinkingLevels(model).includes(thinking)) throw new TransportError('UNSUPPORTED_THINKING');
  if (!model.reasoning) return undefined;
  if (model.api === 'anthropic-messages') {
    if (thinking === 'off') return 'none';
    const mapped = model.thinkingLevelMap?.[thinking];
    const needsMapping = thinking === 'max' || thinking === 'xhigh';
    if (!model.compat?.forceAdaptiveThinking || thinking === 'minimal' ||
        ((needsMapping || mapped !== undefined) && mapped !== thinking)) {
      throw new TransportError('UNSUPPORTED_THINKING');
    }
    return thinking;
  }
  if (model.api === 'openai-completions') {
    const { compat } = model;
    if ((compat?.thinkingFormat && compat.thinkingFormat !== 'openai') || compat?.supportsReasoningEffort === false ||
        compat?.supportsThinkingTokenBudget || compat?.thinkingTokenBudgetField) throw new TransportError('UNSUPPORTED_THINKING');
  }
  const mapped = model.thinkingLevelMap?.[thinking];
  if (thinking === 'off') {
    // Pi omits reasoning entirely for Copilot Responses when off, so it cannot be pinned.
    if (model.api === 'openai-responses' && model.provider === 'github-copilot') throw new TransportError('UNSUPPORTED_THINKING');
    if (model.api !== 'openai-completions' && mapped === undefined) return 'none';
    if (mapped !== 'none') throw new TransportError('UNSUPPORTED_THINKING');
    return mapped;
  }
  if (mapped !== undefined && mapped !== thinking) throw new TransportError('UNSUPPORTED_THINKING');
  return thinking;
}

export function inspectModel(model: Model<string>) {
  if (!supportedModel(model)) return { error: 'UNSUPPORTED_MODEL_API', thinking: [] };
  try { requestEndpoint(model); }
  catch { return { error: 'INVALID_ENDPOINT', thinking: [] }; }
  const thinking = getSupportedThinkingLevels(model).filter(level => {
    try { wireEffort(model, level); return true; }
    catch { return false; }
  });
  return thinking.length ? { thinking } : { error: 'UNSUPPORTED_THINKING', thinking };
}

function matchesMessages(payload: object, managed: boolean, effort: string | undefined): boolean {
  if (!('messages' in payload) || !Array.isArray(payload.messages) || 'fallbacks' in payload ||
      'reasoning' in payload || 'reasoning_effort' in payload) return false;
  const markers = payload.messages.filter(message => 'output_config' in message);
  const thinking = 'thinking' in payload ? payload.thinking : undefined;
  if (effort === undefined) return !thinking && !markers.length && !('output_config' in payload);
  if (!thinking || typeof thinking !== 'object' || !('type' in thinking) || 'budget_tokens' in thinking) return false;
  if (effort === 'none') return thinking.type === 'disabled' && !markers.length && !('output_config' in payload);
  if (thinking.type !== 'adaptive' || !('output_config' in payload)) return false;
  const config = payload.output_config;
  if (!config || typeof config !== 'object' || !('effort' in config)) return false;
  if (!managed) return !markers.length && config.effort === effort;
  // Pi fixes the envelope at low and appends a system marker for each reply.
  return config.effort === 'low' && markers.length > 0 && markers.at(-1) === payload.messages.at(-1) &&
    markers.every(message => message.role === 'system' && message.output_config?.effort === effort);
}

function matchesPayload(init: RequestInit, model: ChildModel, effort: string | undefined): boolean {
  try {
    const encoding = new Headers(init.headers).get('content-encoding');
    let body = init.body;
    if (encoding === 'zstd' && body instanceof Uint8Array) body = zstdDecompressSync(body).toString('utf8');
    else if (encoding) return false;
    if (typeof body !== 'string') return false;
    const payload: unknown = JSON.parse(body);
    if (!payload || typeof payload !== 'object' || !('model' in payload) || payload.model !== model.id) return false;
    const alternativeControls = [
      'enable_thinking', 'thinking_token_budget',
      'chat_template_kwargs', 'chat_template_args', 'provider', 'providerOptions',
    ];
    if (alternativeControls.some(key => Object.hasOwn(payload, key))) return false;
    if (model.api === 'anthropic-messages') return matchesMessages(payload, !!model.compat?.supportsMidConvoEffort, effort);
    if ('thinking' in payload) return false;
    if (model.api !== 'openai-completions') {
      if ('reasoning_effort' in payload || !('input' in payload) || !Array.isArray(payload.input)) return false;
      const updates = payload.input.filter(item => item.type === 'configuration_update');
      if (updates.length && (!model.compat?.supportsMidConvoEffort || !effort || effort === 'none' ||
          updates.some(item => item.reasoning?.effort !== effort))) return false;
      if (!('reasoning' in payload)) return effort === undefined;
      // Pi Responses uses a fixed envelope effort when updates carry the actual level.
      const expected = model.api === 'openai-responses' && updates.length ? 'medium' : effort;
      const reasoning = payload.reasoning;
      return !!reasoning && typeof reasoning === 'object' && 'effort' in reasoning && reasoning.effort === expected;
    }
    if ('reasoning' in payload) return false;
    return 'reasoning_effort' in payload ? payload.reasoning_effort === effort : effort === undefined;
  } catch {
    return false;
  }
}

function policyResponse(): Response {
  return Response.json({ error: { code: 'REQUEST_POLICY', message: 'REQUEST_POLICY' } }, {
    status: 400,
    headers: { 'x-should-retry': 'false' },
  });
}

export function pinTransport(options: {
  model: ChildModel;
  thinking: ModelThinkingLevel;
  apiKey: string;
  fetch: typeof globalThis.fetch;
}): { model: ChildModel; stream: StreamFn; readonly denied: boolean } {
  const { thinking, apiKey, fetch } = options;
  if (!apiKey.trim()) throw new TransportError('MISSING_AUTH');
  let model: ChildModel;
  try {
    model = freezeSnapshot(structuredClone(options.model));
  } catch {
    throw new TransportError('REQUEST_POLICY');
  }
  const endpoint = requestEndpoint(model);
  const effort = wireEffort(model, thinking);
  let denied = false;
  function deny() {
    denied = true;
    return policyResponse();
  }
  const guardedFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : undefined;
    if (url !== endpoint || init?.method !== 'POST' || !matchesPayload(init, model, effort)) return deny();
    const response = await fetch(endpoint, { ...init, redirect: 'error' });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel().catch(() => {});
      return deny();
    }
    return response;
  };
  const stream: StreamFn = (candidate, context, requestOptions) => {
    if (candidate !== model || (requestOptions?.reasoning ?? 'off') !== thinking) {
      denied = true;
      throw new TransportError('REQUEST_POLICY');
    }
    // Pi aliases the package root in extensions. Load the adapter only in the native Node child.
    const settings = { apiKey, reasoning: requestOptions?.reasoning, signal: requestOptions?.signal,
      fetch: guardedFetch, maxRetries: 1 };
    const send = async () => {
      if (model.api === 'anthropic-messages') {
        const adapter = await import('@earendil-works/pi-ai/api/anthropic-messages');
        return adapter.streamSimple(model, context, settings);
      }
      if (model.api === 'openai-codex-responses') {
        const adapter = await import('@earendil-works/pi-ai/api/openai-codex-responses');
        return adapter.streamSimple(model, context, { ...settings, transport: 'sse' });
      }
      if (model.api === 'openai-responses') {
        const adapter = await import('@earendil-works/pi-ai/api/openai-responses');
        return adapter.streamSimple(model, context, settings);
      }
      const adapter = await import('@earendil-works/pi-ai/api/openai-completions');
      return adapter.streamSimple(model, context, settings);
    };
    return send().catch(() => {
      denied = true;
      throw new TransportError('REQUEST_POLICY');
    });
  };
  return { model, stream, get denied() { return denied; } };
}
