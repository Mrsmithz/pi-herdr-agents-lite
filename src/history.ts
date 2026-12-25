import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { LaunchRequest } from './launch.ts';

export function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

function identity(path: string) {
  const stat = statSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export function checkout(cwd: string) {
  function git(...args: string[]) {
    try {
      return execFileSync('git', ['rev-parse', ...args], {
        cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
      }).trim();
    } catch {
      return undefined;
    }
  }
  const dir = git('--absolute-git-dir');
  return { directory: identity(cwd), git: dir && identity(dir), head: dir && git('--verify', 'HEAD') };
}

export type HistoryRef = { file: string; hash: string };

function journal(session: SessionManager, previous: string) {
  const hash = createHash('sha256').update(previous);
  const file = basename(session.getSessionFile()!);
  return {
    append(message: Message) {
      session.appendMessage(message);
      hash.update(`${JSON.stringify(session.getLeafEntry())}\n`);
    },
    ref(): HistoryRef {
      return { file, hash: hash.copy().digest('hex') };
    },
  };
}

export async function newHistory(records: string, id: string, launch: LaunchRequest) {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const session = SessionManager.create(launch.cwd!, records, { id });
  const log = journal(session, `${JSON.stringify(session.getHeader())}\n`);
  const timestamp = Date.now();
  if (launch.instructions) log.append({ role: 'system', content: launch.instructions, timestamp });
  log.append({ role: 'user', content: launch.task, timestamp });
  return log;
}

export async function reopenHistory(records: string, id: string, cwd: string, ref: HistoryRef) {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  try {
    if (basename(ref.file) !== ref.file || !ref.file.endsWith(`_${id}.jsonl`)) throw Error();
    const path = join(records, ref.file);
    const raw = readFileSync(path, 'utf8');
    if (!raw || digest(raw) !== ref.hash) throw Error();
    const session = SessionManager.open(path, records);
    const messages: Message[] = [];
    if (session.getSessionId() !== id || session.getCwd() !== cwd) throw Error();
    for (const entry of session.getEntries()) {
      if (entry.type !== 'message') throw Error();
      const m = entry.message;
      if (m.role !== 'system' && m.role !== 'user' && m.role !== 'assistant' && m.role !== 'toolResult') throw Error();
      messages.push(m);
    }
    if (!messages.some(m => m.role === 'user')) throw Error();
    return { log: journal(session, raw), messages };
  } catch {
    throw Object.assign(Error('Missing or damaged Pi session'), { code: 'INVALID_CHECKPOINT' });
  }
}
