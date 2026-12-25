import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.env.XDG_RUNTIME_DIR!;
const id = process.argv[2]!;
const trace = (event: string) => appendFileSync(join(root, 'trace'), `${id} ${event}\n`);

if (existsSync(join(root, 'wrong-pane'))) process.env.HERDR_PANE_ID = 'other';

const steps = [
  ['write', { path: 'sample.txt', content: 'before' }, 'Successfully wrote'],
  ['edit', { path: 'sample.txt', edits: [{ oldText: 'before', newText: 'after' }] }, 'Successfully replaced'],
  ['read', { path: 'sample.txt' }, 'after'],
  ['ls', {}, 'sample.txt'],
  ['find', { pattern: '*.txt' }, 'sample.txt'],
  ['grep', { pattern: 'after' }, 'sample.txt'],
  ['bash', { command: 'printf "shell:%s" "$(cat sample.txt)"' }, 'shell:after'],
] as const;

function response(content: string, name?: string, args?: object) {
  const delta = name ? { tool_calls: [{ index: 0, id: `call_${name}`, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] } : { content };
  const event = { choices: [{ index: 0, delta, finish_reason: name ? 'tool_calls' : 'stop' }] };
  return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } });
}

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const body = await request.json();
  const record = join(root, 'pi', 'pi-herdr-agents-lite', 'executions', `${id}.json`);
  const { state, child, pane, tools } = JSON.parse(readFileSync(record, 'utf8'));
  const advertised = body.tools?.map((tool: { function: { name: string } }) => tool.function.name) ?? [];
  if (JSON.stringify(tools) !== JSON.stringify(advertised)) {
    trace('incorrect-tools');
    return Response.error();
  }
  if (state !== 'running' || child.pid !== process.pid || pane.pane_id !== process.env.HERDR_PANE_ID ||
      request.headers.get('authorization') !== 'Bearer synthetic-key' || body.model !== 'alpha' ||
      body.reasoning_effort !== 'medium' || request.url !== 'https://fixture.invalid/v1/chat/completions') {
    trace('invalid');
    return Response.error();
  }
  trace('request');
  const task = body.messages[0].content;
  if (task === 'pause after write') {
    if (body.messages.length === 1) {
      trace('write');
      return response('', 'write', { path: 'once.txt', content: 'initial' });
    }
    const last = body.messages.at(-1);
    if (last.role === 'tool') {
      trace('waiting');
      request.signal.addEventListener('abort', () => trace('interrupted'));
      await delay(15_000, undefined, { signal: request.signal });
    }
    const history = JSON.stringify(body.messages);
    if (advertised.join() !== 'write' || !history.includes('Successfully wrote') ||
        !history.includes('Reassess') || !history.includes('HEAD changed') || !history.includes('finish now')) {
      return response('lost history or permissions');
    }
    return response(history.includes('continued once') ? 'continued twice' : 'continued once');
  }
  if (task === 'crash once' && body.messages.length === 1) process.exit(7);
  if (task === 'exercise tools') {
    const results = body.messages.filter((m: { role: string }) => m.role === 'tool');
    const previous = steps[results.length - 1];
    if (previous && !JSON.stringify(results.at(-1).content).includes(previous[2])) {
      return response(`unexpected ${previous[0]} result: ${JSON.stringify(results.at(-1).content)}`);
    }
    const step = steps[results.length];
    if (step) return response('', step[0], step[1]);
    return response('all tools ran');
  }
  if (task === 'denied write' && body.messages.length === 1) {
    trace('attempt-write');
    return response('', 'write', { path: 'forbidden', content: 'unexpected' });
  }
  if (task === 'long shell' && body.messages.length === 1) {
    return response('', 'bash', { command: 'echo $$ > shell.pid; exec sleep 30' });
  }
  if (task === 'crash during tool') {
    const timer = setInterval(() => {
      if (existsSync('started.txt')) process.exit(7);
    }, 10);
    timer.unref();
    return response('', 'bash', { command: 'echo started > started.txt; sleep 1' });
  }
  if (task === 'ignore stop') {
    process.on('SIGTERM', () => trace('term'));
    await delay(20_000);
  }
  if (task === 'hold') {
    request.signal.addEventListener('abort', () => trace('aborted'));
    await delay(15_000, undefined, { signal: request.signal });
  }
  if (task === 'wait for exit') {
    const timer = setInterval(() => {
      if (existsSync(join(root, 'release'))) {
        clearInterval(timer);
        trace('exiting');
      }
    }, 20);
  }
  return response('fixture report');
};
