import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getModels } from '@earendil-works/pi-ai/compat';
import { createHost, errorDetails } from '../src/api.ts';
import { communications } from '../src/communication.ts';

const options = { cwd: process.cwd(), sessionId: 'fixture', async resolve(): Promise<never> {
  assert.fail('invalid requests must not resolve a model');
} };
const request = { name: 'test', task: 'do nothing', model: 'fixture/alpha', thinking: 'low' as const, tools: [] };

test('API checks version and capabilities without a provider or Herdr call', () => {
  assert.throws(() => createHost(options, { apiVersion: 2 }), { code: 'UNSUPPORTED_API_VERSION' });
  assert.throws(() => createHost(options, { apiVersion: 1, requires: ['nestedAgents'] }), { code: 'UNSUPPORTED_CAPABILITY' });
  const api = createHost(options, { apiVersion: 1 });
  assert.equal(api.apiVersion, 1);
  assert.equal(api.capabilities().backend, 'legacy-herdr');
  assert.deepEqual(api.capabilities().apis, ['openai-completions', 'openai-codex-responses', 'openai-responses', 'anthropic-messages']);
});

test('Pi catalog changes cannot silently alter the pinnable efforts of supported providers', () => {
  const models = (['github-copilot', 'openai-codex', 'openai'] as const).flatMap(provider => getModels(provider));
  const host = createHost({ ...options, findModel: id => models.find(m => `${m.provider}/${m.id}` === id) });
  for (const [id, api, levels] of [
    ['github-copilot/gemini-4-carbon', 'openai-completions', 'low medium high'],
    ['github-copilot/claude-haiku-5.5', 'anthropic-messages', 'off low medium high xhigh max'],
    ['github-copilot/gpt-6-luna', 'openai-responses', 'low medium high xhigh max'],
    ['openai-codex/gpt-6-luna', 'openai-codex-responses', 'off low medium high xhigh max'],
    ['openai/gpt-4o', 'openai-responses', 'off'],
  ] as const) {
    assert.equal(models.find(m => `${m.provider}/${m.id}` === id)?.api, api, id);
    assert.deepEqual(host.inspectModel(id).thinking, levels.split(' '), id);
  }
  assert.equal(host.inspectModel('unknown/missing').error, 'MODEL_UNAVAILABLE');
});

test('invalid input and stale session handles cannot reach the resolver', async () => {
  const host = createHost(options);
  await assert.rejects(host.launch({ ...request, task: '' }));
  await assert.rejects(host.resume({ executionId: 'not-an-id' }));
  const detached = createHost({ ...options, isCurrent: () => false });
  await assert.rejects(detached.launch(request), { code: 'SESSION_MISMATCH' });
  assert.throws(() => detached.list(), { code: 'SESSION_MISMATCH' });
  assert.throws(() => detached.subscribe(() => assert.fail()), { code: 'SESSION_MISMATCH' });
  assert.deepEqual(errorDetails(Error('request contained synthetic-secret')), {
    code: 'EXECUTION_FAILED', message: 'Execution failed.',
  });
});

test('notification limits survive resume and do not consume help', async () => {
  let now = 1;
  const send = (contact: ReturnType<typeof communications>, name = 'agent_notify', message = 'review needed') =>
    contact.tools.find(tool => tool.name === name)!.execute('id', { message });
  const first = communications({ count: 0 }, () => now);
  await assert.rejects(send(first, 'agent_notify', '  '), /INVALID_MESSAGE/);
  await send(first);
  const resumed = communications({ count: 1, last: now }, () => now);
  now += 59_999;
  await assert.rejects(send(resumed), /NOTIFICATION_LIMIT/);
  now++;
  for (let count = 2; count <= 5; count++, now += 60_000) await send(resumed);
  await assert.rejects(send(resumed), /NOTIFICATION_LIMIT/);
  assert.equal((await send(resumed, 'agent_ping', 'Where is the fixture?')).terminate, true);
  assert.equal(resumed.question, 'Where is the fixture?');
  await assert.rejects(send(resumed, 'agent_ping'), /INVALID_MESSAGE/);
});
