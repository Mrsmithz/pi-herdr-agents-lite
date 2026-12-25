import { connect } from 'node:net';
import { channel } from './channel.ts';
import { prepareChild, type ChildRuntime } from './child.ts';
import { identify } from './identity.ts';

const [, , executionId, path] = process.argv;
if (!path || !executionId || !process.env.HERDR_PANE_ID) throw Error('INVALID_PANE');
const socket = connect(path);
const { send, receive } = channel(socket);
const stop = new AbortController();
socket.once('close', () => {
  setTimeout(() => process.kill(process.pid, 'SIGTERM'), 5000).unref();
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), 10_000).unref();
  stop.abort();
});
socket.setTimeout(15_000, () => socket.destroy());

try {
  send({ executionId, pane: process.env.HERDR_PANE_ID, cwd: process.cwd(), ...identify(process.pid) });
  const config = await receive();
  if (!config || typeof config !== 'object' || !('launch' in config) || !('model' in config) ||
      !('apiKey' in config) || typeof config.apiKey !== 'string') throw Error('INVALID_CONFIG');
  const start = prepareChild(config.launch, {
    cwd: process.cwd(), model: config.model as ChildRuntime['model'], apiKey: config.apiKey,
    fetch: globalThis.fetch, createTool: () => undefined,
  });
  send('ready');
  if (await receive() !== 'start') throw Error('NOT_AUTHORIZED');
  socket.setTimeout(0);
  console.log('Agent running');
  const result = await start(stop.signal);
  socket.write(`${JSON.stringify(result)}\n`, () => socket.unref());
  console.log(result.kind === 'report' ? 'Report sent' : 'Agent stopped');
} catch {
  console.error('Agent could not finish');
  process.exitCode = 1;
  socket.end();
}
