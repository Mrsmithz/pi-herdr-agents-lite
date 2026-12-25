import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { identify, observe, type Identity } from './identity.ts';

const exec = promisify(execFile);

async function herdr(...args: string[]) {
  const { stdout } = await exec('herdr', args, { timeout: 5000 });
  return stdout;
}

async function query(...args: string[]) {
  const response = JSON.parse(await herdr(...args));
  if (!response?.result) throw Error('HERDR_RESPONSE');
  return response.result;
}

export interface Pane {
  workspace_id: string;
  tab_id: string;
  pane_id: string;
  terminal_id: string;
}

function pane(value: Pane, workspace: string): Pane {
  const { workspace_id, tab_id, pane_id, terminal_id } = value;
  if (workspace_id !== workspace || ![tab_id, pane_id, terminal_id].every(id => typeof id === 'string' && id.length)) {
    throw Error('HERDR_TARGET');
  }
  return { workspace_id, tab_id, pane_id, terminal_id };
}

function literal(value: string) {
  if (/\p{Cc}/u.test(value)) throw Error('HERDR_ARGUMENT');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function foreground(target: Pane) {
  const { process_info } = await query('pane', 'process-info', '--pane', target.pane_id);
  if (process_info.pane_id !== target.pane_id || !Array.isArray(process_info.foreground_processes)) {
    throw Error('HERDR_TARGET');
  }
  return process_info;
}

const entry = `${import.meta.dirname}/pane-child.ts`;

function idle(info: { foreground_processes: { pid: number }[]; shell_pid: number }) {
  return info.foreground_processes.length === 1 && info.foreground_processes[0]?.pid === info.shell_pid;
}

export async function owns(target: Pane, child: Identity, executionId: string): Promise<boolean> {
  const info = await foreground(target);
  return info.foreground_processes.some((p: { pid: number; argv: string[] }) =>
    p.pid === child.pid && Array.isArray(p.argv) && p.argv[0] === process.execPath &&
    p.argv[1] === entry && p.argv[2] === executionId) && observe(child) === 'alive';
}

export class LegacyPanes {
  readonly workspace: string;
  #active = new Set<Pane>();
  #pending = Promise.resolve();

  constructor(workspace: string) {
    if (!/^w\d+$/.test(workspace)) throw Error('HERDR_WORKSPACE');
    this.workspace = workspace;
  }

  #serialize<T>(operation: () => Promise<T>) {
    const next = this.#pending.then(operation);
    this.#pending = next.then(() => {}, () => {});
    return next;
  }

  async #present(target: Pane) {
    const { panes } = await query('pane', 'list', '--workspace', this.workspace);
    return panes.some((p: Pane) => p.pane_id === target.pane_id && p.tab_id === target.tab_id &&
      p.terminal_id === target.terminal_id && p.workspace_id === this.workspace);
  }

  create(cwd: string) {
    return this.#serialize(async () => {
      let sibling: Pane | undefined;
      for (const candidate of this.#active) {
        if (await this.#present(candidate)) {
          sibling = candidate;
          break;
        }
        this.#active.delete(candidate);
      }
      const created = sibling
        ? (await query('pane', 'split', '--pane', sibling.pane_id, '--direction', 'right', '--cwd', cwd, '--no-focus')).pane
        : (await query('tab', 'create', '--workspace', this.workspace, '--label', 'Agents', '--cwd', cwd, '--no-focus')).root_pane;
      const target = pane(created, this.workspace);
      if (sibling && target.tab_id !== sibling.tab_id) throw Error('HERDR_TARGET');
      this.#active.add(target);
      return target;
    });
  }

  async dispatch(target: Pane, executionId: string, socket: string) {
    if (!this.#active.has(target) || !await this.#present(target)) throw Error('HERDR_TARGET');
    const info = await foreground(target);
    if (!idle(info)) throw Error('HERDR_BUSY');
    const shell = identify(info.shell_pid);
    const args = [process.execPath, entry, executionId, socket];
    await herdr('pane', 'run', target.pane_id, args.map(literal).join(' '));
    return shell;
  }

  close(target: Pane, shell: Identity) {
    return this.#serialize(async () => {
      if (!this.#active.delete(target) || !await this.#present(target)) return;
      const info = await foreground(target);
      if (info.shell_pid !== shell.pid || !idle(info) || observe(shell) !== 'alive') return;
      await herdr('pane', 'close', target.pane_id);
    });
  }
}
