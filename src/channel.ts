import { once } from 'node:events';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export function channel(socket: Socket, onInterrupt?: () => void) {
  const lines = createInterface({ input: socket });
  if (onInterrupt) lines.on('line', line => {
    if (line === '"interrupt"') onInterrupt();
  });
  const messages = lines[Symbol.asyncIterator]();
  socket.on('error', () => socket.destroy());
  socket.on('close', () => lines.close());
  return {
    send(value: unknown) {
      socket.write(`${JSON.stringify(value)}\n`);
    },
    async receive(): Promise<unknown> {
      for (;;) {
        const message = await messages.next();
        if (message.done) throw Error('CHANNEL_CLOSED');
        if (!onInterrupt || message.value !== '"interrupt"') return JSON.parse(message.value);
      }
    },
  };
}

export async function withChannel<T>(connect: (path: string, accept: () => Promise<Socket>) => Promise<T>) {
  const dir = mkdtempSync('/tmp/pi-lite-');
  const path = join(dir, 'channel');
  const server = createServer();
  let socket: Socket | undefined;
  const connection = new Promise<Socket>(resolve => {
    server.once('connection', client => {
      socket = client;
      client.on('error', () => client.destroy());
      server.close();
      resolve(client);
    });
  });
  let removed = false;
  async function accept() {
    const timeout = AbortSignal.timeout(10_000);
    const client = await Promise.race([connection, once(timeout, 'abort').then(() => { throw Error('START_TIMEOUT'); })]);
    rmdirSync(dir);
    removed = true;
    if (client.destroyed) throw Error('CHANNEL_CLOSED');
    client.setTimeout(10_000, () => client.destroy());
    return client;
  }
  try {
    server.listen(path);
    await once(server, 'listening');
    return await connect(path, accept);
  } finally {
    socket?.destroy();
    if (server.listening) server.close();
    if (!removed) rmdirSync(dir);
  }
}
