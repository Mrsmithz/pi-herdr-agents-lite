import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zstdDecompressSync } from 'node:zlib';
import { normalizeContext } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
import { prepareChild, runChild, type ChildRuntime } from '../src/child.ts';
import { paneTools } from '../src/pane-tools.ts';
import { pinTransport } from '../src/transport.ts';
import { codexKey, codexResponse } from './codex.ts';
import { haikuResponse } from './anthropic.ts';

const launch = { name: 'review', task: 'Read the fixture', instructions: 'Report the result',
  model: 'fixture/alpha', thinking: 'medium', tools: ['read'] };

function fixture(...responses: (string | number)[]) {
  const requests: Request[] = [];
  const effects: string[] = [];
  const runtime: ChildRuntime = {
    cwd: process.cwd(),
    model: { api: 'openai-completions', provider: 'fixture', id: 'alpha', name: 'Alpha',
      baseUrl: 'https://fixture.invalid/v1', reasoning: true, input: ['text'],
      thinkingLevelMap: { off: 'none' }, contextWindow: 8192, maxTokens: 512,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    apiKey: 'synthetic',
    async fetch(input, init) {
      const request = new Request(input, init);
      requests.push(request);
      const reply = responses.shift();
      if (typeof reply !== 'string') {
        return Response.json({ error: { message: 'synthetic secret' } },
          { status: reply ?? 400, headers: { 'retry-after-ms': '1' } });
      }
      const call = reply.startsWith('tool:');
      const delta = call ? { tool_calls: [{ index: 0, id: 'call1', type: 'function',
        function: { name: reply.slice(5), arguments: '{}' } }] } : { content: reply };
      const event = { choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] };
      return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } });
    },
    createTool(name, cwd) {
      return { name, label: name, description: 'fixture', parameters: obj({}), async execute() {
        effects.push(name);
        return { content: [{ type: 'text', text: readFileSync(join(cwd, 'sample'), 'utf8') }], details: {} };
      } };
    },
  };
  return { requests, effects, runtime };
}

test('runs a permitted read and pins the serialized model and effort through retry and continuation', async t => {
  const { requests, effects, runtime } = fixture(429, 'tool:read', 'correct');
  runtime.cwd = mkdtempSync(join(tmpdir(), 'lite-'));
  t.after(() => rmSync(runtime.cwd, { recursive: true, force: true }));
  writeFileSync(join(runtime.cwd, 'sample'), 'fixture contents');
  const result = runChild(launch, runtime);
  runtime.model.id = 'changed-after-launch';
  assert.deepEqual(await result, { kind: 'report', report: 'correct' });
  assert.equal(requests.length, 3);
  assert.deepEqual(effects, ['read']);
  for (const request of requests) {
    assert.equal(request.url, 'https://fixture.invalid/v1/chat/completions');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    const body = await request.json();
    assert.equal(body.model, 'alpha');
    assert.equal(body.reasoning_effort, 'medium');
    assert.deepEqual(body.tools.map((tool: { function: { name: string } }) => tool.function.name), ['read']);
    assert.equal(body.messages[0].content, launch.instructions);
    assert.equal(body.messages[1].content, launch.task);
    if (request === requests.at(-1)) assert.match(JSON.stringify(body.messages.at(-1)), /fixture contents/);
  }
});

test('pane tools use the selected directory and never widen the original allowlist', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'lite-tools-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'sample'), 'local file');
  const tools: ('read' | 'write')[] = ['read'];
  const factory = paneTools(tools);
  tools.push('write');
  const createTool = await factory;
  assert.equal(createTool('write', cwd), undefined);
  assert.equal(createTool('bash', cwd), undefined);
  assert.equal((await paneTools([]))('read', cwd), undefined);
  const read = createTool('read', cwd);
  assert.ok(read);
  const result = await read.execute('call', { path: 'sample' });
  assert.deepEqual(result.content, [{ type: 'text', text: 'local file' }]);
});

test('prepares a validated child without starting a provider request', async () => {
  const { runtime, requests } = fixture('answer');
  const start = prepareChild(launch, runtime);
  assert.equal(requests.length, 0);
  assert.throws(() => prepareChild(launch, { ...runtime, createTool: () => undefined }), { code: 'TOOL_UNAVAILABLE' });
  assert.deepEqual(await start(AbortSignal.abort()), { kind: 'aborted' });
  assert.equal(requests.length, 0);
});

test('rejects invalid plans before any send or execution', async () => {
  const { runtime, effects, requests } = fixture();
  for (const [change, code] of [
    [{ thinking: 'max' }, 'UNSUPPORTED_THINKING'],
    [{ model: 'fixture/al' }, 'MODEL_MISMATCH'],
    [{ model: 'other/alpha' }, 'MODEL_MISMATCH'],
    [{ cwd: './package.json' }, 'INVALID_CWD'],
    [{ worktree: { branch: 'try' } }, 'UNSUPPORTED_WORKTREE'],
  ] as const) await assert.rejects(runChild({ ...launch, ...change }, runtime), { code });
  const remapped = { ...runtime.model, thinkingLevelMap: { medium: 'low' } };
  await assert.rejects(runChild(launch, { ...runtime, model: remapped }), { code: 'UNSUPPORTED_THINKING' });
  await assert.rejects(runChild(launch, { ...runtime, apiKey: '' }), { code: 'MISSING_AUTH' });
  await assert.rejects(runChild(launch, { ...runtime, createTool: () => undefined }), { code: 'TOOL_UNAVAILABLE' });
  await assert.rejects(runChild(launch, { ...runtime, model: { ...runtime.model, baseUrl: 'http://insecure.invalid' } }), { code: 'INVALID_ENDPOINT' });
  assert.deepEqual(requests, []);
  assert.deepEqual(effects, []);
});

for (const denied of ['read', 'bash', 'agent_launch']) {
  test(`an empty allowlist blocks ${denied} without a follow-up request`, async () => {
    const { runtime, effects, requests } = fixture(`tool:${denied}`, 'false success');
    assert.deepEqual(await runChild({ ...launch, tools: [] }, runtime), { kind: 'failed', code: 'TOOL_DENIED' });
    assert.deepEqual(effects, []);
    assert.equal(requests.length, 1);
  });
}

test('does not send after cancellation or leak provider errors', async () => {
  const { runtime, requests } = fixture(401);
  assert.deepEqual(await runChild(launch, runtime, AbortSignal.abort()), { kind: 'aborted' });
  assert.equal(requests.length, 0);
  assert.deepEqual(await runChild(launch, runtime), { kind: 'failed', code: 'PROVIDER_ERROR' });
  assert.equal(requests.length, 1);
});

test('requires nonempty final text and sends the explicit off mapping', async () => {
  const { runtime, requests } = fixture('  ');
  assert.deepEqual(await runChild({ ...launch, thinking: 'off' }, runtime), { kind: 'failed', code: 'MISSING_REPORT' });
  assert.equal((await requests[0]?.json()).reasoning_effort, 'none');
});

test('rejects a different model or changed effort at dispatch', () => {
  const { runtime, requests } = fixture();
  const { stream, model } = pinTransport({ ...runtime, thinking: 'medium' });
  const context = normalizeContext({ messages: [] });
  assert.throws(() => stream({ ...model, id: 'beta' }, context, { reasoning: 'medium' }), { code: 'REQUEST_POLICY' });
  assert.throws(() => stream(model, context, { reasoning: 'high' }), { code: 'REQUEST_POLICY' });
  assert.deepEqual(requests, []);
});

test('blocks incompatible wire formats even when Pi reports the level as supported', async () => {
  for (const provider of ['openrouter', 'xai']) {
    const { runtime, requests } = fixture('should never arrive');
    runtime.model.provider = provider;
    const result = await runChild({ ...launch, model: `${provider}/alpha` }, runtime);
    assert.deepEqual(requests, []);
    assert.deepEqual(result, { kind: 'failed', code: 'REQUEST_POLICY' });
  }
});

test('only off is valid for a non-reasoning model', async () => {
  const { runtime, requests } = fixture('answer');
  runtime.model.reasoning = false;
  delete runtime.model.thinkingLevelMap;
  await assert.rejects(runChild(launch, runtime), { code: 'UNSUPPORTED_THINKING' });
  const result = await runChild({ ...launch, thinking: 'off' }, runtime);
  assert.deepEqual(result, { kind: 'report', report: 'answer' });
  assert.equal(requests.length, 1);
  assert.equal('reasoning_effort' in await requests[0]?.json(), false);
});

test('Codex checks the compressed SSE payload on retries and rejects effort changes in history', async () => {
  const { runtime, requests } = fixture();
  runtime.model = { ...runtime.model, api: 'openai-codex-responses', compat: { supportsMidConvoEffort: true },
    thinkingLevelMap: { off: null, minimal: 'low' } };
  runtime.apiKey = codexKey;
  runtime.fetch = async (input, init) => {
    requests.push(new Request(input, init));
    if (requests.length === 1) return new Response('busy', { status: 429, headers: { 'retry-after-ms': '1' } });
    return codexResponse();
  };
  const history: NonNullable<ChildRuntime['history']> = [];
  runtime.checkpoint = async message => { history.push(message); };
  await assert.rejects(runChild({ ...launch, thinking: 'minimal' }, runtime), { code: 'UNSUPPORTED_THINKING' });
  assert.deepEqual(await runChild(launch, runtime), { kind: 'report', report: 'done' });
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.url, 'https://fixture.invalid/v1/codex/responses');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.get('content-encoding'), 'zstd');
    const body = JSON.parse(zstdDecompressSync(await request.bytes()).toString());
    assert.equal(body.model, 'alpha');
    assert.equal(body.reasoning.effort, 'medium');
  }
  const message = history[0];
  assert.ok(message?.role === 'assistant');
  message.providerThinkingLevel = 'high';
  assert.deepEqual(await runChild(launch, { ...runtime, history }), { kind: 'failed', code: 'REQUEST_POLICY' });
  assert.equal(requests.length, 2);
});

function haiku() {
  const { runtime, requests, effects } = fixture();
  runtime.model = { ...runtime.model, api: 'anthropic-messages', id: 'claude-haiku-5.5', provider: 'github-copilot',
    baseUrl: 'https://copilot.invalid', thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
    compat: { forceAdaptiveThinking: true, supportsMidConvoEffort: true } };
  runtime.fetch = async (input, init) => {
    requests.push(new Request(input, init));
    return haikuResponse();
  };
  return { runtime, requests, effects, request: { ...launch, model: 'github-copilot/claude-haiku-5.5' } };
}

test('Copilot Haiku pins every effort marker across retries, tool calls and resumed history', async t => {
  const { runtime, requests, effects, request } = haiku();
  runtime.cwd = mkdtempSync(join(tmpdir(), 'lite-'));
  t.after(() => rmSync(runtime.cwd, { recursive: true, force: true }));
  writeFileSync(join(runtime.cwd, 'sample'), 'fixture contents');
  runtime.fetch = async (input, init) => {
    requests.push(new Request(input, init));
    if (requests.length === 1) return new Response('busy', { status: 429, headers: { 'retry-after-ms': '1' } });
    return haikuResponse(requests.length === 2);
  };
  const history: NonNullable<ChildRuntime['history']> = [];
  runtime.checkpoint = async message => { history.push(message); };
  assert.deepEqual(await runChild(request, runtime), { kind: 'report', report: 'done' });
  assert.deepEqual(effects, ['read']);
  assert.equal(requests.length, 3);
  for (const outgoing of requests) {
    assert.equal(outgoing.url, 'https://copilot.invalid/v1/messages?beta=true');
    assert.equal(outgoing.redirect, 'error');
    const body = await outgoing.json();
    assert.equal(body.model, 'claude-haiku-5.5');
    assert.equal(body.thinking.type, 'adaptive');
    assert.equal(body.output_config.effort, 'low');
    assert.equal(body.messages.at(-1).output_config.effort, 'medium');
    if (outgoing === requests.at(-1)) assert.match(JSON.stringify(body.messages), /fixture contents/);
  }
  const message = history[0];
  assert.ok(message?.role === 'assistant');
  message.providerThinkingLevel = 'high';
  assert.deepEqual(await runChild(request, { ...runtime, history }), { kind: 'failed', code: 'REQUEST_POLICY' });
  assert.equal(requests.length, 3);
});

test('Anthropic checks direct adaptive effort and refuses server-side model fallbacks', async () => {
  const { runtime, requests, request } = haiku();
  runtime.model = { ...runtime.model, api: 'anthropic-messages', compat: { forceAdaptiveThinking: true } };
  assert.deepEqual(await runChild(request, runtime), { kind: 'report', report: 'done' });
  assert.equal((await requests[0]!.json()).output_config.effort, 'medium');
  runtime.model.compat = { forceAdaptiveThinking: true, allowedFallbackModels: [
    { provider: 'github-copilot', model: 'other', cost: runtime.model.cost },
  ] };
  assert.deepEqual(await runChild(request, runtime), { kind: 'failed', code: 'REQUEST_POLICY' });
  assert.equal(requests.length, 1);
});

test('Haiku sends disabled thinking explicitly and rejects lossy effort mappings before dispatch', async () => {
  const { runtime, requests, request } = haiku();
  await assert.rejects(runChild({ ...request, thinking: 'minimal' }, runtime), { code: 'UNSUPPORTED_THINKING' });
  assert.equal(requests.length, 0);
  assert.deepEqual(await runChild({ ...request, thinking: 'off' }, runtime), { kind: 'report', report: 'done' });
  const body = await requests[0]!.json();
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(body.output_config, undefined);
  assert.equal(body.messages.at(-1).role, 'user');
});

test('Responses pins standard effort, explicit off and non-reasoning requests', async () => {
  for (const [thinking, reasoning, effort] of [['low', true, 'low'], ['off', true, 'none'], ['off', false, undefined]] as const) {
    const { runtime, requests } = fixture();
    runtime.model = { ...runtime.model, api: 'openai-responses', compat: {}, reasoning };
    runtime.fetch = async (input, init) => {
      requests.push(new Request(input, init));
      return codexResponse();
    };
    assert.deepEqual(await runChild({ ...launch, thinking }, runtime), { kind: 'report', report: 'done' });
    assert.equal(requests.length, 1);
    const request = requests[0]!;
    assert.equal(request.url, 'https://fixture.invalid/v1/responses');
    assert.equal(request.redirect, 'error');
    const body = await request.json();
    assert.equal(body.model, 'alpha');
    assert.equal(body.reasoning?.effort, effort);
  }
});

test('Copilot Responses checks the actual effort on retries and rejects conflicting history', async () => {
  const { runtime, requests } = fixture();
  runtime.model = { ...runtime.model, provider: 'github-copilot', id: 'gpt-6-luna', api: 'openai-responses',
    baseUrl: 'https://copilot.invalid', compat: { supportsMidConvoEffort: true } };
  runtime.fetch = async (input, init) => {
    requests.push(new Request(input, init));
    if (requests.length === 1) return Response.json({}, { status: 429, headers: { 'retry-after-ms': '1' } });
    return codexResponse();
  };
  const history: NonNullable<ChildRuntime['history']> = [];
  runtime.checkpoint = async message => { history.push(message); };
  const request = { ...launch, model: 'github-copilot/gpt-6-luna', thinking: 'low' };
  await assert.rejects(runChild({ ...request, thinking: 'off' }, runtime), { code: 'UNSUPPORTED_THINKING' });
  for (const samplingParams of [{ input: [] }, { model: 'other' }, { reasoning: { effort: 'low' } }]) {
    const model: ChildRuntime['model'] = { ...runtime.model, samplingParams };
    assert.deepEqual(await runChild(request, { ...runtime, model }), { kind: 'failed', code: 'REQUEST_POLICY' });
  }
  assert.equal(requests.length, 0);
  assert.deepEqual(await runChild(request, runtime), { kind: 'report', report: 'done' });
  assert.equal(requests.length, 2);
  for (const outgoing of requests) {
    assert.equal(outgoing.url, 'https://copilot.invalid/responses');
    assert.equal(outgoing.headers.get('x-initiator'), 'user');
    const body = await outgoing.json();
    assert.equal(body.model, 'gpt-6-luna');
    assert.equal(body.reasoning.effort, 'medium');
    assert.deepEqual(body.input.filter((item: { type: string }) => item.type === 'configuration_update'),
      [{ type: 'configuration_update', reasoning: { effort: 'low' } }]);
  }
  const message = history[0];
  assert.ok(message?.role === 'assistant');
  message.providerThinkingLevel = 'high';
  assert.deepEqual(await runChild(request, { ...runtime, history }), { kind: 'failed', code: 'REQUEST_POLICY' });
  assert.equal(requests.length, 2);
});

test('rejects a redirect instead of forwarding credentials', async () => {
  const { runtime, requests } = fixture(307, 'unexpected');
  assert.deepEqual(await runChild(launch, runtime), { kind: 'failed', code: 'REQUEST_POLICY' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.redirect, 'error');
});

test('propagates cancellation to an in-flight provider request', { timeout: 3000 }, async () => {
  const { runtime } = fixture();
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  runtime.fetch = async (input, init) => {
    const { signal } = new Request(input, init);
    signals.push(signal);
    controller.abort();
    signal.throwIfAborted();
    return Response.error();
  };
  assert.deepEqual(await runChild(launch, runtime, controller.signal), { kind: 'aborted' });
  assert.deepEqual(signals.map(signal => signal.aborted), [true]);
});
