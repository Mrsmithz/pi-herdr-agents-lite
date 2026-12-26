import assert from 'node:assert/strict';
import { test } from 'node:test';
import { supportsPanes } from '../src/legacy.ts';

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
