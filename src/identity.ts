import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function supportedPlatform() {
  return process.platform === 'linux' || process.platform === 'darwin';
}

function ps(...args: string[]) {
  return execFileSync('/bin/ps', args, { encoding: 'utf8', timeout: 2000,
    stdio: ['ignore', 'pipe', 'ignore'], env: { LC_ALL: 'C', TZ: 'UTC0' } }).trim();
}

export function hasChildren(pid: number) {
  if (!validPid(pid)) throw new RangeError('Invalid PID');
  if (process.platform === 'linux') return !!readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
  if (process.platform !== 'darwin') throw Error('UNSUPPORTED_PLATFORM');
  const parents = ps('-axo', 'ppid=').split(/\s+/);
  if (parents.some(id => !/^\d+$/.test(id))) throw Error('INVALID_PROCESS_LIST');
  return parents.includes(String(pid));
}

export type Identity = { pid: number; start: string };

function validPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fff_ffff;
}

export function darwinIdentity(pid: number, row: string): Identity {
  const fields = row.trim().split(/[ \t]+/);
  const [actual, state, weekday, month, day, clock, year] = fields;
  if (!validPid(pid) || actual !== String(pid) || !state || !/^[IRSU][<NXVLs+]*$/.test(state)) {
    throw Error('INVALID_PROCESS_STATE');
  }
  if (fields.length !== 7 || !day || !/^\d{1,2}$/.test(day)) throw Error('INVALID_PROCESS_START');
  const utc = `${weekday}, ${day.padStart(2, '0')} ${month} ${year} ${clock} GMT`;
  const start = new Date(utc);
  if (start.toUTCString() !== utc) throw Error('INVALID_PROCESS_START');
  return { pid, start: String(start.getTime()) };
}

export function identify(pid: number): Identity {
  if (!validPid(pid)) throw new RangeError('Invalid PID');
  if (process.platform === 'darwin') {
    return darwinIdentity(pid, ps('-ww', '-p', String(pid), '-o', 'pid=', '-o', 'state=', '-o', 'lstart='));
  }
  if (process.platform !== 'linux') throw Error('UNSUPPORTED_PLATFORM');

  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const end = stat.lastIndexOf(')');
  const fields = stat.slice(end + 2).split(/\s+/);
  if (fields[0] === 'T' || fields[0] === 't') throw Error('PROCESS_STOPPED');
  const start = fields[22 - 3];
  if (!stat.startsWith(`${pid} (`) || end < 0 || start === undefined || !/^[0-9]+$/.test(start)) {
    throw new Error(`Invalid /proc stat for PID ${pid}`);
  }
  return { pid, start };
}

export function observe(identity: Identity): 'alive' | 'exited' | 'uncertain' {
  const { pid, start } = identity;
  if (!supportedPlatform() || !validPid(pid) || typeof start !== 'string' || !/^[0-9]+$/.test(start)) {
    return 'uncertain';
  }

  try {
    process.kill(pid, 0);
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH' ? 'exited' : 'uncertain';
  }

  try {
    return identify(pid).start === start ? 'alive' : 'uncertain';
  } catch {
    return 'uncertain';
  }
}
