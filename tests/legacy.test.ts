import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LegacyPanes, supportsPanes } from '../src/legacy.ts';

test('Legacy panes accept Herdr public IDs past w9 without accepting a different parent workspace', () => {
  for (const workspace of ['w1', 'wG', 'w10', 'wZ0']) {
    assert.equal(new LegacyPanes(workspace, `${workspace}:p1`).workspace, workspace);
  }
  assert.equal(new LegacyPanes('wG', 'wG:pA').workspace, 'wG');
  for (const pane of ['w1:p1', 'wG1:p1', 'wG:t1', 'wG:p', 'wG:p1:extra']) {
    assert.throws(() => new LegacyPanes('wG', pane), /HERDR_WORKSPACE/);
  }
  assert.throws(() => new LegacyPanes('w-', 'w-:p1'), /HERDR_WORKSPACE/);
});

test('Legacy compatibility requires pane capabilities rather than an exact release string', () => {
  const methods = ['current', 'list', 'split', 'process_info', 'send_input', 'close', 'report_agent',
    'report_metadata', 'release_agent', 'future_method'];
  const schema = (names: string[]) => ({ protocol: 23, schemas: { request: {
    oneOf: names.map(name => ({ properties: { method: { const: `pane.${name}` } } })),
  } } });
  assert.equal(supportsPanes(schema(methods)), true);
  assert.equal(supportsPanes(schema(methods.filter(name => name !== 'process_info'))), false);
  assert.equal(supportsPanes({ version: '0.9.5' }), false);
  assert.equal(supportsPanes(null), false);
});
