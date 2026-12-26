import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { renderAgents } from '../src/widget.ts';

const agent = { name: 'Review 審査', model: 'fixture/alpha', thinking: 'medium', state: 'running', startedAt: 5000 } as const;

test('the widget shows each execution, distinguishes uncertain work and uses the original start time', () => {
  const rows = [agent, { ...agent, name: 'Research', state: 'uncertain' as const, startedAt: 69_000 }];
  const screen = renderAgents(rows, 72, 70_000).map(line => stripTerminalSequences(line));
  assert.match(screen[0]!, /^╭─ Subagents ─+ 1 active · 1 open ─╮$/);
  assert.match(screen[1]!, /^│ 01:05  Review 審査 +alpha\|medium · running… │$/);
  assert.match(screen[2]!, /^│ 00:01  Research +alpha\|medium · uncertain │$/);
  assert.match(screen[3]!, /^╰─+╯$/);
  assert.deepEqual(renderAgents([], 72), []);
});

test('narrow and resized widgets fit terminal columns with long model IDs and wide names', () => {
  const rows = [{ ...agent, name: '💡 e\u0301 検証'.repeat(30), model: 'fixture/long-model-name' }];
  for (let width = 1; width <= 120; width++) {
    const lines = renderAgents(rows, width, 70_000);
    assert.equal(lines.length, 3);
    for (const line of lines) assert.equal(visibleWidth(line), width);
  }
  assert.deepEqual(renderAgents(rows, 0), []);
});
