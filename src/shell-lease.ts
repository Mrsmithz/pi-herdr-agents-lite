import { execFileSync } from 'node:child_process';
import { closeSync, constants, existsSync, lstatSync, openSync, renameSync } from 'node:fs';

export const mkfifo = '/usr/bin/mkfifo';

export function reserveShell(record: string) {
  const path = `${record}.shell`;
  execFileSync(mkfifo, ['-m', '600', path], { timeout: 2000, stdio: 'ignore' });
  return path;
}

export function leasedCommand(path: string, command: string) {
  const quoted = `'${path.replaceAll("'", "'\\''")}'`;
  // Read/write opens without waiting for a peer. Recheck after opening to reject a concurrent seal.
  return `[[ -p ${quoted} ]] || exit 125
exec 9<>${quoted} || exit 125
[[ -p ${quoted} ]] || exit 125
${command}`;
}

export function shellReleased(path: string): boolean {
  const sealed = `${path}.sealed`;
  try {
    if (!existsSync(sealed)) renameSync(path, sealed);
    if (!lstatSync(sealed).isFIFO()) return false;
    // A nonblocking writer gets ENXIO only once the last inherited reader has closed.
    closeSync(openSync(sealed, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW));
    return false;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENXIO';
  }
}
