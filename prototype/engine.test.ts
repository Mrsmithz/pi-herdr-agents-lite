import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { normalizeContext } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { child, deniedFetches, model, type Policy } from './engine.ts';

const policy: Policy = { model: 'fixture/alpha', thinking: 'medium', tools: ['read'] };
const results: object[] = [];

const save = (name: string, value: unknown) => writeFileSync(`${process.env.OUTPUT}/${name}.json`, JSON.stringify(value, null, 2) + '\n');
after(() => {
  save('environment', { platform: platform(), arch: arch(), release: release(), node: process.version,
    isolation: process.env.ISOLATION, revision: process.env.REVISION, pi: '1.11.0', pnpm: '10.28.2' });
  save('results', results);
  assert.deepEqual(deniedFetches, []);
});

function scenario(expected: string, check: (fixture: ReturnType<typeof recorder>) => Promise<void>) {
  test(expected, async () => {
    const fixture = recorder();
    const row = { expected, observed: fixture.trace, status: 'fail' };
    results.push(row);
    await check(fixture);
    assert.equal(fixture.trace.unplanned, 0);
    assert.deepEqual(deniedFetches, []);
    row.status = 'pass';
  });
}

function recorder() {
  const trace = { requests: [] as object[], executed: [] as string[], denied: [] as string[], unplanned: 0 };
  const replies: (string | number)[] = [];
  const receive: Parameters<typeof child>[1] = body => {
    const reply = replies.shift();
    if (reply === undefined) trace.unplanned++;
    trace.requests.push({ model: body.model, effort: body.reasoning_effort, roles: body.messages.map(m => m.role), reply });
    if (typeof reply === 'number' || reply === undefined) {
      return Response.json({ error: { message: 'offline failure' } }, { status: reply ?? 400, headers: { 'retry-after-ms': '1' } });
    }
    const done = reply === 'done';
    const delta = done ? { content: 'complete' } : { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: reply, arguments: '{}' } }] };
    const event = { choices: [{ index: 0, delta, finish_reason: done ? 'stop' : 'tool_calls' }] };
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  };
  return { trace, replies, launch: (pin = policy, faults?: Parameters<typeof child>[3]) => child(pin, receive, trace.executed, faults, trace.denied) };
}

scenario('Initial request, permitted read and tool continuation retain medium effort', async ({ trace, replies, launch }) => {
  replies.push('read', 'done');
  const result = await launch().run();
  assert.deepEqual(trace.executed, ['read']);
  assert.deepEqual(trace.requests, [
    { model: 'alpha', effort: 'medium', roles: ['user'], reply: 'read' },
    { model: 'alpha', effort: 'medium', roles: ['user', 'assistant', 'tool'], reply: 'done' },
  ]);
  assert.equal(result.stopReason, 'stop');
});

scenario('HTTP 429 retries once without changing the model or high effort', async ({ trace, replies, launch }) => {
  replies.push(429, 'done');
  const result = await launch({ ...policy, thinking: 'high' }).run();
  assert.deepEqual(trace.requests, [429, 'done'].map(reply => ({ model: 'alpha', effort: 'high', roles: ['user'], reply })));
  assert.equal(result.stopReason, 'stop');
});

scenario('Provider rejection ends in error without substitution', async ({ trace, replies, launch }) => {
  replies.push(401);
  const result = await launch().run();
  assert.equal(result.stopReason, 'error');
  assert.equal(trace.requests.length, 1);
});

scenario('Resume from a serialized transcript retains context, model, off effort and permissions', async ({ trace, replies, launch }) => {
  const original: Policy = { ...policy, thinking: 'off' };
  replies.push('done', 'done');
  const saved = JSON.parse(JSON.stringify(await launch(original).run()));
  for (const drift of [{ tools: ['read', 'bash'] }, { thinking: 'low' as const }]) {
    await assert.rejects(launch({ ...original, ...drift }).run(saved), /RESUME_POLICY/);
  }
  assert.equal(trace.requests.length, 1);
  const result = await launch(original).run(saved);
  assert.equal(result.stopReason, 'stop');
  assert.deepEqual(trace.requests, [['user'], ['user', 'assistant', 'user']].map(roles => ({ model: 'alpha', effort: 'none', roles, reply: 'done' })));
});

scenario('Unknown model, unsupported effort and unrecognized or parent tools fail before sending', async ({ trace, launch }) => {
  assert.throws(() => launch({ ...policy, model: 'fixture/al' }), /UNKNOWN_MODEL/);
  assert.throws(() => launch({ ...policy, thinking: 'max' }), /UNSUPPORTED_THINKING/);
  for (const name of ['agent_launch', 'agent_resume', 'third_party']) {
    assert.throws(() => launch({ ...policy, tools: [name] }), /UNKNOWN_TOOL/);
  }
  assert.deepEqual(trace.requests, []);
});

scenario('Reject model, provider, endpoint and effort changes from Pi request preparation', async ({ launch, trace }) => {
  for (const drift of [{ id: 'beta' }, { provider: 'other' }, { baseUrl: 'https://other.invalid' }]) {
    await assert.rejects(launch(policy, { prepareRequest: ({ model }) => ({ model: { ...model, ...drift } }) }).run(), /REQUEST_POLICY/);
  }
  await assert.rejects(launch(policy, { prepareRequest: () => ({ thinkingLevel: 'low' }) }).run(), /REQUEST_POLICY/);
  assert.deepEqual(trace.requests, []);
});

scenario('Recheck policy after tool use, not just at launch', async ({ trace, replies, launch }) => {
  replies.push('read');
  await assert.rejects(launch(policy, { prepareRequest: () => trace.requests.length ? { thinkingLevel: 'off' } : undefined }).run(), /REQUEST_POLICY/);
  assert.equal(trace.requests.length, 1);
  assert.deepEqual(trace.executed, ['read']);
});

scenario('Deny an auxiliary Pi call without the guarded transport', async ({ trace }) => {
  const response = await streamSimple(model, normalizeContext({ messages: [{ role: 'user', content: 'auxiliary', timestamp: 1 }] }),
    { apiKey: 'synthetic', reasoning: 'low', maxRetries: 0 }).result();
  assert.equal(response.stopReason, 'error');
  trace.denied.push(...deniedFetches.splice(0));
  assert.deepEqual(trace.denied, ['NO_AUXILIARY_FETCH']);
  assert.deepEqual(trace.requests, []);
});

scenario('Reject model and effort drift in serialized requests before fake transport delivery', async ({ trace, launch }) => {
  for (const change of [{ model: 'beta' }, { reasoning_effort: 'low' }]) {
    const before = trace.denied.length;
    const result = await launch(policy, { mutatePayload: body => Object.assign({}, body, change) }).run();
    assert.equal(result.stopReason, 'error');
    assert.ok(trace.denied.length > before && trace.denied.every(reason => reason === 'WIRE_POLICY'));
  }
  assert.deepEqual(trace.requests, []);
});

for (const [name, tools, injected] of [['read', [], false], ['write', ['read'], false], ['agent_launch', ['read'], false], ['bash', ['read'], true]] as const) {
  scenario(`Deny ${name} with [${tools}]${injected ? ' even when erroneously registered' : ''}`, async ({ trace, replies, launch }) => {
    replies.push(name, 'done');
    const result = await launch({ ...policy, tools: [...tools] }, injected ? { extraTool: name } : {}).run();
    const denial = result.messages.find(m => m.role === 'toolResult');
    assert.equal(denial?.isError, true);
    assert.match(JSON.stringify(denial?.content), injected ? /TOOL_POLICY/ : /not found/);
    assert.deepEqual(trace.executed, []);
    assert.equal(trace.requests.length, 2);
    assert.equal(result.stopReason, 'stop');
  });
}
