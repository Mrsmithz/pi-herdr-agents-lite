import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { ProcessTerminal, TuiMainScreen, visibleWidth } from '@earendil-works/pi-tui';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { transcript } from '../src/activity.ts';
import { paneStatus } from '../src/pane-status.ts';

initTheme();

function capture() {
  const ui = new TuiMainScreen(new ProcessTerminal());
  ui.requestRender = () => {};
  const emit = transcript(ui);
  function output(width = 80) {
    const lines = ui.render(width);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width);
      assert.doesNotMatch(line, /\x1b\]52|data\x07|\u009b|\u202e/);
    }
    return stripVTControlCharacters(lines.join('\n'));
  }
  return { emit, output };
}

const partial: AssistantMessage = {
  role: 'assistant', content: [], api: 'openai-responses', provider: 'fixture', model: 'alpha',
  timestamp: 0, stopReason: 'stop', usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
};

test('Pi renders live Markdown in place without exposing reasoning, instructions or terminal commands', () => {
  const { emit, output } = capture();
  emit({ type: 'message_start', message: { role: 'system', content: 'private instructions', timestamp: 0 } });
  emit({ type: 'message_start', message: { role: 'user', content: 'Review tests', timestamp: 0 } });
  emit({ type: 'message_start', message: partial });
  const message: AssistantMessage = { ...partial, content: [
    { type: 'thinking', thinking: 'private reasoning' },
    { type: 'text', text: '**Checking** tests.\x1b]52;c;data\x07\u009b2J\u202e' },
  ] };
  emit({ type: 'message_update', message, assistantMessageEvent: { type: 'text_delta', partial: message, contentIndex: 1, delta: 'tests.' } });
  assert.match(output(), /Review tests[\s\S]+Checking tests/);
  assert.doesNotMatch(output(), /private|\*\*/);
  emit({ type: 'message_end', message: { ...partial, content: [{ type: 'text', text: 'Checking tests. All passed.' }] } });
  assert.match(output(), /Checking tests\. All passed\./);
  assert.equal(output().match(/Checking/g)?.length, 1);
  emit({ type: 'message_end', message: { ...partial, content: [{ type: 'text', text: 'Final-only response' }] } });
  assert.match(output(), /Final-only response/);
});

test('Pi updates concurrent tools in place, including live output, edit diffs and errors on resize', () => {
  const { emit, output } = capture();
  const bash = { toolCallId: 'a', toolName: 'bash', args: { command: 'pnpm check' } };
  const edit = { toolCallId: 'b', toolName: 'edit', args: { path: 'src/例.ts' } };
  emit({ type: 'tool_execution_start', ...bash });
  emit({ type: 'tool_execution_start', ...edit });
  emit({ type: 'tool_execution_end', ...edit, isError: false, result: { content: [], details: { diff: '-1 before\n+1 after' } } });
  emit({ type: 'tool_execution_update', ...bash, partialResult: { content: [{ type: 'text', text: 'Running…\x1b]52;c;data\x07' }] } });
  assert.match(output(), /\$ pnpm check[\s\S]+Running…[\s\S]+edit src\/例.ts[\s\S]+before[\s\S]+after/);
  emit({ type: 'tool_execution_end', ...bash, isError: true, result: { content: [{ type: 'text', text: 'Failed' }] } });
  assert.match(output(20), /Failed/);
  assert.match(output(), /Took \d+\.\ds/);
  assert.doesNotMatch(output(), /Running/);
  assert.equal(output().match(/pnpm check/g)?.length, 1);
});

test('status counts resumed usage once and uses the last request for context, not cumulative tokens', () => {
  const launch = { name: '审查', model: 'fixture/alpha', thinking: 'medium', task: 'Inspect' } as const;
  const message = { ...partial, usage: { ...partial.usage, input: 20, output: 10, cacheRead: 15, cacheWrite: 5, totalTokens: 50 } };
  const status = paneStatus({ ...launch, tools: ['read'] }, 1000, [message]);
  status.record(message);
  const lines = status.render(80);
  const text = stripVTControlCharacters(lines.join('\n'));
  assert.match(text, /\[审查\] — 1 tool/);
  assert.match(text, /↑40 ↓20 R30 W10 5\.0%\/1\.0k +alpha • medium/);
  for (const width of [1, 3, 14, 22, 44]) {
    assert.ok(status.render(width).every(line => visibleWidth(line) <= width));
  }
});
