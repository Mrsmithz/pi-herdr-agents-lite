import { readFileSync } from 'node:fs';

export type Identity = { pid: number; start: string };

function validPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fff_ffff;
}

export function identify(pid: number): Identity {
  if (!validPid(pid)) throw new RangeError('Invalid PID');
  if (process.platform !== 'linux') throw new Error('Process identity requires Linux');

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
  if (process.platform !== 'linux' || !validPid(pid) || typeof start !== 'string' || !/^[0-9]+$/.test(start)) {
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
