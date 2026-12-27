import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAgentSession, createEventBus, createToolSearchExtension, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { ProcessTerminal, stripTerminalSequences, TuiMainScreen, type Component } from '@earendil-works/pi-tui';
import { Type } from 'typebox';
import { codexKey } from '../codex.ts';
import type { Host } from '../../src/api.ts';
import type { LaunchRequest } from '../../src/launch.ts';
import type { PaneRuntime } from '../../src/supervisor.ts';

export async function checkExtension(runtime: PaneRuntime, paneId: string, until: (test: () => boolean) => Promise<void>) {
  const { cwd, model, apiKey } = runtime;
  const originalFetch = globalThis.fetch;
  const agentDir = process.env.PI_CODING_AGENT_DIR!;
  process.env.HERDR_PANE_ID = paneId;
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: {
    fixture: { baseUrl: model.baseUrl, apiKey, api: model.api, models: [model] },
    codex: { baseUrl: model.baseUrl, apiKey: codexKey, api: 'openai-codex-responses',
      models: [{ id: 'beta', name: 'Beta', reasoning: true }] },
  } }));
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ 'github-copilot': {
    type: 'oauth', access: 'synthetic;proxy-ep=proxy.copilot.invalid;', refresh: 'fixture',
    expires: Date.now() + 3600000, availableModelIds: ['gpt-6-luna', 'claude-haiku-5.5'],
  } }), { mode: 0o600 });
  const eventBus = createEventBus();
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: true });
  const request = { name: 'SDK test', task: 'hold', model: 'fixture/alpha', thinking: 'medium', tools: ['bash', 'read'] } satisfies LaunchRequest;
  let ack: unknown;
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, eventBus,
    extensionFactories: [createToolSearchExtension(), pi => pi.registerTool({ name: 'fixture_delegate', label: 'Fixture', description: 'Test delegation',
      parameters: Type.Object({}), async execute(_id, _params, _signal, _update, ctx) {
        const outcome = await ctx.executeTool('agent_launch', request);
        ack = outcome.result.details;
        return outcome.result;
      } })],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [process.env.LITE_TEST_PACKAGE ?? join(process.cwd(), 'src/extension.ts')] });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await createAgentSession({ cwd, agentDir, model, resourceLoader: loader, settingsManager,
    sessionManager: SessionManager.inMemory(cwd) });
  const errors: unknown[] = [];
  const lookup = () => {
    const replies: Host[] = [];
    eventBus.emit('pi-herdr-agents-lite:request', { apiVersion: 1, requires: ['resume'], respond: ({ api }: { api: Host }) => replies.push(api) });
    assert.equal(replies.length, 1);
    return replies[0]!;
  };
  const run = async (name: string, params: unknown) => {
    const ctx = session.extensionRunner.createToolContext('parent_call', undefined);
    const tool = session.getToolDefinition(name);
    assert.ok(tool && session.getCallableToolNames().includes(name));
    return (await tool.execute('parent_call', params, undefined, undefined, ctx)).details;
  };
  try {
    const tui = new TuiMainScreen(new ProcessTerminal());
    let renders = 0;
    tui.requestRender = () => { renders++; };
    let widget: (Component & { dispose?(): void }) | undefined;
    const screen = () => widget?.render(80).map(line => stripTerminalSequences(line)).join('\n') ?? '';
    const ui = session.extensionRunner.getUIContext();
    await session.bindExtensions({ onError: error => errors.push(error), mode: 'tui', uiContext: {
      ...ui,
      setWidget(key, content, options) {
        if (key !== 'pi-herdr-agents-lite') return;
        widget?.dispose?.();
        if (!content) { widget = undefined; return; }
        assert.equal(options?.placement, 'aboveEditor');
        assert.equal(typeof content, 'function');
        if (typeof content === 'function') widget = content(tui, ui.theme);
      },
    } });
    const tools = session.getAllTools().filter(tool => tool.name.startsWith('agent_'));
    assert.equal(tools.length, 8);
    assert.ok(tools.every(tool => tool.exposure === 'deferred' && !session.getActiveToolNames().includes(tool.name)));
    assert.ok(session.getActiveToolNames().includes('tool_search'));
    const search = session.getToolDefinition('tool_search');
    assert.ok(search);
    const context = session.extensionRunner.createToolContext('search', undefined);
    const found = await search.execute('search', { query: 'Herdr subagent', limit: 1 }, undefined, undefined, context);
    assert.deepEqual(found.details, { loaded: ['agent_launch'] });
    assert.ok(session.getActiveToolNames().includes('agent_launch'));
    const first = lookup();
    assert.deepEqual(first.list(), []);
    const denied = await run('agent_launch', { ...request, tools: [...request.tools, 'grep', 'find'] });
    assert.deepEqual(denied, { error: { code: 'TOOL_DENIED',
      message: 'Parent session does not allow: grep, find. No child started. Request only active parent tools.' } });
    assert.deepEqual(first.list({ includeFinished: true }), []);
    let requests = 0;
    globalThis.fetch = async (input, init) => {
      const outgoing = new Request(input, init);
      assert.equal(outgoing.url, 'https://fixture.invalid/v1/chat/completions');
      const call = ++requests === 1;
      const delta = call ? { tool_calls: [{ index: 0, id: 'parent_call', type: 'function',
        function: { name: 'fixture_delegate', arguments: '{}' } }] } : { content: 'ack' };
      const event = { choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] };
      return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    };
    await assert.rejects(first.launch({ ...request, model: 'fixture/unavailable', thinking: 'medium' }), { code: 'MODEL_UNAVAILABLE' });
    const rejected = await run('agent_launch', { ...request, model: 'fixture/unavailable' });
    assert.deepEqual(rejected, { error: { code: 'MODEL_UNAVAILABLE', message: 'Model unavailable.' } });
    delete process.env.HERDR_PANE_ID;
    const missingPane = await run('agent_launch', request);
    assert.deepEqual(missingPane, { error: { code: 'HERDR_UNAVAILABLE',
      message: 'HERDR_PANE_ID is missing. Start Pi inside a Legacy Herdr pane, not a regular terminal or Herdr Core.' } });
    process.env.HERDR_PANE_ID = paneId;
    await session.prompt('Delegate the fixture.');
    assert.equal(requests, 2);
    assert.ok(ack && typeof ack === 'object' && 'state' in ack && ack.state === 'starting' &&
      'executionId' in ack && typeof ack.executionId === 'string', JSON.stringify(ack));
    const { executionId } = ack;
    await until(() => first.result(executionId).state === 'running');
    assert.match(screen(), /Subagents .*1 active.*\n.*SDK test .*alpha\|medium · running…/);
    const previous = renders;
    await until(() => renders > previous);
    assert.equal(requests, 2);
    await session.reload();
    assert.throws(() => first.list(), { code: 'SESSION_MISMATCH' });
    const reloaded = lookup();
    assert.equal(reloaded.list()[0]?.executionId, executionId);
    assert.match(screen(), /SDK test .*running…/);
    const stopping = await run('agent_interrupt', { executionId });
    assert.ok(stopping && typeof stopping === 'object' && 'state' in stopping && stopping.state === 'stopping');
    await until(() => requests > 2 && !session.isStreaming);
    const result = await run('agent_result', { executionId });
    assert.ok(result && typeof result === 'object' && 'outcome' in result && result.outcome === 'interrupted');
    assert.deepEqual(result, reloaded.result(executionId));
    assert.equal(screen(), '');
    await session.reload();
    assert.deepEqual(await run('agent_list', {}), []);
    assert.equal(requests, 3);
    assert.equal(session.messages.filter(m => m.role === 'custom' && m.customType === 'pi-herdr-agents-lite').length, 1);
    const host = lookup();
    const codex = await host.launch({ ...request, task: 'Read only', model: 'codex/beta', thinking: 'medium', tools: ['read'] });
    await until(() => host.result(codex.executionId).state === 'finished' && !session.isStreaming);
    const answer = await run('agent_result', { executionId: codex.executionId });
    assert.ok(answer && typeof answer === 'object' && 'report' in answer && answer.report === 'done', JSON.stringify(answer));
    assert.equal(requests, 4);
    assert.ok(host.capabilities().apis.includes('openai-responses'));
    const copilot = await host.launch({ ...request, task: 'Read only', model: 'github-copilot/gpt-6-luna', thinking: 'low', tools: [] });
    await until(() => host.result(copilot.executionId).state === 'finished' && !session.isStreaming);
    const copilotResult = host.result(copilot.executionId);
    assert.ok('report' in copilotResult && copilotResult.report === 'done', JSON.stringify(copilotResult));
    assert.equal(requests, 5);
    assert.ok(host.capabilities().apis.includes('anthropic-messages'));
    const haiku = await host.launch({ ...request, task: 'Read only', model: 'github-copilot/claude-haiku-5.5' });
    await until(() => host.result(haiku.executionId).state === 'finished' && !session.isStreaming);
    const report = host.result(haiku.executionId);
    assert.ok('report' in report && report.report === 'done', JSON.stringify(report));
    assert.equal(requests, 6);
    assert.equal(screen(), '');
    assert.deepEqual(errors, []);
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    globalThis.fetch = originalFetch;
    delete process.env.HERDR_PANE_ID;
  }
}
