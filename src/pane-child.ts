import { registerHooks } from 'node:module';
import { connect } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { channel } from './channel.ts';
import type { ChildRuntime } from './child.ts';
import { identify } from './identity.ts';
import { parseLaunch } from './launch.ts';

const [, , executionId, path, piDir] = process.argv;
if (!path || !executionId || !piDir || !process.env.HERDR_PANE_ID) throw Error('INVALID_PANE');
// Managed installs omit Pi peers. Resolve them from the launching Pi, not the task's checkout.
const parentURL = pathToFileURL(join(piDir, 'package.json')).href;
const source = new URL('./', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(source) && /^@earendil-works\/pi-(ai|agent-core|coding-agent)(\/|$)/.test(specifier)) {
      return next(specifier, { ...context, parentURL });
    }
    return next(specifier, context);
  },
});
const { prepareChild } = await import('./child.ts');
const socket = connect(path);
const stop = new AbortController();
const { send, receive } = channel(socket, () => stop.abort());
socket.once('close', () => stop.abort());
stop.signal.addEventListener('abort', () => {
  setTimeout(() => process.kill(process.pid, 'SIGTERM'), 5000).unref();
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), 10_000).unref();
}, { once: true });
socket.setTimeout(15_000, () => socket.destroy());

try {
  send({ executionId, pane: process.env.HERDR_PANE_ID, cwd: process.cwd(), ...identify(process.pid) });
  const config = await receive();
  if (!config || typeof config !== 'object' || !('launch' in config) || !('model' in config) ||
      !('quota' in config) || !('history' in config) || !Array.isArray(config.history) || !('apiKey' in config) || typeof config.apiKey !== 'string') throw Error('INVALID_CONFIG');
  const launch = parseLaunch(config.launch);
  const lease = 'shellLease' in config && typeof config.shellLease === 'string' ? config.shellLease : undefined;
  if (launch.tools.includes('bash') && !lease) throw Error('INVALID_CONFIG');
  process.env.PI_OFFLINE = '1';
  const createTool = launch.tools.length ? await (await import('./pane-tools.ts')).paneTools(launch.tools, lease) : () => undefined;
  const start = prepareChild(launch, {
    cwd: process.cwd(), model: config.model as ChildRuntime['model'], apiKey: config.apiKey,
    fetch: globalThis.fetch, createTool, history: config.history,
    communication: config.quota as ChildRuntime['communication'],
    async checkpoint(message) {
      if (message.role === 'toolResult' && launch.tools.some(name => name === message.toolName)) {
        process.stdout.write(`${message.toolName} · ${message.isError ? 'error' : 'done'}\n`);
      }
      send({ kind: 'checkpoint', message });
      if (await receive() !== 'saved') throw Error('CHECKPOINT_FAILED');
    },
  });
  send('ready');
  if (await receive() !== 'start') throw Error('NOT_AUTHORIZED');
  socket.setTimeout(0);
  if (process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H');
  process.stdout.write(`${launch.name} · running\n${launch.model} · ${launch.thinking}\n`);
  const result = await start(stop.signal);
  socket.write(`${JSON.stringify(result)}\n`, () => socket.unref());
  process.stdout.write(`${result.kind === 'report' ? 'Report sent' : result.kind}\n`);
} catch {
  process.stderr.write('Agent could not finish\n');
  process.exitCode = 1;
  socket.end();
}
