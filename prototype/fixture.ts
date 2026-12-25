// Test-only shared records, outside both the repository and the managed checkout.
import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const root = dirname(import.meta.filename);
export function save(key: string, data: unknown) {
  const path = `${root}/${key}.json`;
  writeFileSync(`${path}.tmp`, JSON.stringify(data));
  renameSync(`${path}.tmp`, path);
}
export function load(key: string) {
  return JSON.parse(readFileSync(`${root}/${key}.json`, 'utf8'));
}

// The caller treats any observation failure as unknown, never as proof of exit.
export function birth(pid: number): string {
  if (process.platform === 'linux') {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]; // field 22: start ticks
  }
  return execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
}
export function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}
export function admitNotification(history: number[], now: number) {
  if (history.length >= 5 || now - (history.at(-1) ?? -Infinity) < 60_000) return false;
  history.push(now);
  return true;
}
