import type { StreamFn } from '@earendil-works/pi-agent-core';
import { getSupportedThinkingLevels, type Model, type ModelThinkingLevel } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';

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

function completionsEndpoint(baseUrl: string): string {
  if (!/^https:\/\/[^/?#\\@\s]+(?:\/[^?#\\\s]*)?$/i.test(baseUrl)) {
    throw new TransportError('INVALID_ENDPOINT');
  }
  const separator = baseUrl.endsWith('/') ? '' : '/';
  const endpoint = URL.parse(`${baseUrl}${separator}chat/completions`);
  if (!endpoint) throw new TransportError('INVALID_ENDPOINT');
  return endpoint.href;
}

function wireEffort(model: Model<'openai-completions'>, thinking: ModelThinkingLevel): string | undefined {
  if (!getSupportedThinkingLevels(model).includes(thinking)) throw new TransportError('UNSUPPORTED_THINKING');
  const { compat } = model;
  if (compat?.thinkingFormat && compat.thinkingFormat !== 'openai') {
    throw new TransportError('UNSUPPORTED_THINKING');
  }
  if (!model.reasoning) return undefined;
  if (compat?.supportsReasoningEffort === false || compat?.supportsThinkingTokenBudget || compat?.thinkingTokenBudgetField) {
    throw new TransportError('UNSUPPORTED_THINKING');
  }
  const mapped = model.thinkingLevelMap?.[thinking];
  if (thinking === 'off') {
    if (mapped !== 'none') throw new TransportError('UNSUPPORTED_THINKING');
    return mapped;
  }
  if (mapped !== undefined && mapped !== thinking) throw new TransportError('UNSUPPORTED_THINKING');
  return thinking;
}

function matchesPayload(body: BodyInit | null | undefined, modelId: string, effort: string | undefined): boolean {
  if (typeof body !== 'string') return false;
  try {
    const payload: unknown = JSON.parse(body);
    if (!payload || typeof payload !== 'object' || !('model' in payload) || payload.model !== modelId) return false;
    const alternativeControls = [
      'thinking', 'reasoning', 'enable_thinking', 'thinking_token_budget',
      'chat_template_kwargs', 'chat_template_args', 'provider', 'providerOptions',
    ];
    if (alternativeControls.some(key => Object.hasOwn(payload, key))) return false;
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
  model: Model<'openai-completions'>;
  thinking: ModelThinkingLevel;
  apiKey: string;
  fetch: typeof globalThis.fetch;
}): { model: Model<'openai-completions'>; stream: StreamFn; readonly denied: boolean } {
  const { thinking, apiKey, fetch } = options;
  if (!apiKey.trim()) throw new TransportError('MISSING_AUTH');
  let model: Model<'openai-completions'>;
  try {
    model = freezeSnapshot(structuredClone(options.model));
  } catch {
    throw new TransportError('REQUEST_POLICY');
  }
  const endpoint = completionsEndpoint(model.baseUrl);
  const effort = wireEffort(model, thinking);
  let denied = false;
  function deny() {
    denied = true;
    return policyResponse();
  }
  const guardedFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : undefined;
    if (url !== endpoint || init?.method !== 'POST' || !matchesPayload(init.body, model.id, effort)) return deny();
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
    try {
      return streamSimple(model, context, {
        apiKey,
        reasoning: requestOptions?.reasoning,
        signal: requestOptions?.signal,
        fetch: guardedFetch,
        maxRetries: 1,
      });
    } catch {
      denied = true;
      throw new TransportError('REQUEST_POLICY');
    }
  };
  return { model, stream, get denied() { return denied; } };
}
