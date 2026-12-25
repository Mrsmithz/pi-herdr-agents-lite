import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.env.XDG_RUNTIME_DIR!;
const id = process.argv[2]!;
const trace = (event: string) => appendFileSync(join(root, 'trace'), `${id} ${event}\n`);

if (existsSync(join(root, 'wrong-pane'))) process.env.HERDR_PANE_ID = 'other';

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const body = await request.json();
  const record = join(root, 'pi', 'pi-herdr-agents-lite', 'executions', `${id}.json`);
  const { state, child, pane } = JSON.parse(readFileSync(record, 'utf8'));
  if (state !== 'running' || child.pid !== process.pid || pane.pane_id !== process.env.HERDR_PANE_ID ||
      request.headers.get('authorization') !== 'Bearer synthetic-key' || body.model !== 'alpha' ||
      body.reasoning_effort !== 'medium' || request.url !== 'https://fixture.invalid/v1/chat/completions') {
    trace('invalid');
    return Response.error();
  }
  trace('request');
  const task = body.messages.at(-1).content;
  if (task === 'crash') process.exit(7);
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
  const event = { choices: [{ index: 0, delta: { content: 'fixture report' }, finish_reason: 'stop' }] };
  return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } });
};
