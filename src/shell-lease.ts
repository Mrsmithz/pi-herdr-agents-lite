import { spawnSync } from 'node:child_process';
import { existsSync, renameSync, writeFileSync } from 'node:fs';

export function reserveShell(record: string) {
  const path = `${record}.shell`;
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  return path;
}

export function leasedCommand(path: string, command: string) {
  const quoted = `'${path.replaceAll("'", "'\\''")}'`;
  return `exec {lite_fd}<${quoted} || exit 125
/usr/bin/flock -sn "$lite_fd" || exit 125
[[ -e ${quoted} ]] || exit 125
${command}`;
}

export function shellReleased(path: string): boolean {
  // Seal before probing. A just-spawned shell must hold the shared lock and still see the original path.
  const sealed = `${path}.sealed`;
  try {
    if (!existsSync(sealed)) renameSync(path, sealed);
    return spawnSync('/usr/bin/flock', ['-xn', sealed, '/usr/bin/true'], { timeout: 2000, stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}
