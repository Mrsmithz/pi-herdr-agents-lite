import { execFile } from 'node:child_process';
import { extname, sep } from 'node:path';
import { promisify } from 'node:util';
import { getPackageDir } from '@earendil-works/pi-coding-agent';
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

const entry = `${import.meta.dirname}/pane-child${extname(import.meta.filename)}`;

function idle(info: { foreground_processes: { pid: number }[]; shell_pid: number }) {
  return info.foreground_processes.length === 1 && info.foreground_processes[0]?.pid === info.shell_pid;
}

export async function owns(target: Pane, child: Identity, executionId: string): Promise<boolean> {
  const info = await foreground(target);
  return info.foreground_processes.some((p: { pid: number; argv: string[] }) =>
    p.pid === child.pid && Array.isArray(p.argv) && p.argv[0] === process.execPath &&
    p.argv[1] === entry && p.argv[2] === executionId) && observe(child) === 'alive';
}

export async function createWorkspace(cwd: string, branch: string, base: string) {
  const result = await query('worktree', 'create', '--cwd', cwd, '--branch', branch, '--base', base,
    '--no-focus', '--trust-repository');
  const tree = result.worktree;
  const target = pane(result.root_pane, result.workspace.workspace_id);
  if (!tree.is_linked_worktree || tree.open_workspace_id !== target.workspace_id || tree.branch !== branch ||
      tree.path !== result.root_pane.cwd || result.workspace.worktree?.checkout_path !== tree.path) {
    throw Error('HERDR_TARGET');
  }
  const info = await foreground(target);
  if (!idle(info)) throw Error('HERDR_BUSY');
  return { path: tree.path as string, pane: target, shell: identify(info.shell_pid) };
}

export type Workspace = Awaited<ReturnType<typeof createWorkspace>>;

export async function verifyWorkspace({ path, pane: target, shell }: Workspace) {
  const { workspaces } = await query('workspace', 'list');
  const workspace = workspaces.find((w: Pane) => w.workspace_id === target.workspace_id);
  if (workspace?.worktree?.checkout_path !== path || !workspace.worktree.is_linked_worktree ||
      workspace.tab_count !== 1 || workspace.pane_count !== 1) throw Error('HERDR_TARGET');
  const { panes } = await query('pane', 'list');
  let found = false;
  for (const p of panes) {
    if (p.pane_id === target.pane_id && p.terminal_id === target.terminal_id && p.tab_id === target.tab_id &&
        p.workspace_id === target.workspace_id && p.foreground_cwd === path) found = true;
    else if (p.workspace_id === target.workspace_id || [p.cwd, p.foreground_cwd].some(cwd =>
      cwd === path || cwd?.startsWith(path + sep))) throw Error('HERDR_BUSY');
  }
  if (!found) throw Error('HERDR_TARGET');
  const info = await foreground(target);
  if (!idle(info) || info.shell_pid !== shell.pid || observe(shell) !== 'alive') throw Error('HERDR_BUSY');
}

export async function removeWorkspace({ pane, path }: Workspace) {
  const result = await query('worktree', 'remove', '--workspace', pane.workspace_id, '--trust-repository');
  if (result.type !== 'worktree_removed' || result.path !== path || result.workspace_id !== pane.workspace_id ||
      result.forced !== false) throw Error('HERDR_TARGET');
}

export async function currentWorkspace() {
  try {
    if (process.platform !== 'linux' || !process.env.HERDR_PANE_ID ||
        (await herdr('--version')).trim() !== 'herdr 0.9.5') throw Error();
    const { pane: current } = await query('pane', 'current', '--current');
    if (current.pane_id !== process.env.HERDR_PANE_ID || !/^w\d+$/.test(current.workspace_id)) throw Error();
    return current.workspace_id as string;
  } catch {
    throw Object.assign(Error('Run inside a Legacy Herdr 0.9.5 pane on Linux.'), { code: 'HERDR_UNAVAILABLE' });
  }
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

  async dispatch(target: Pane, executionId: string, socket: string, workspace?: Workspace) {
    if (workspace) {
      if (target !== workspace.pane || target.workspace_id === this.workspace) throw Error('HERDR_TARGET');
      await verifyWorkspace(workspace);
    } else if (!this.#active.has(target) || !await this.#present(target)) throw Error('HERDR_TARGET');
    const info = await foreground(target);
    if (!idle(info)) throw Error('HERDR_BUSY');
    const shell = identify(info.shell_pid);
    if (workspace && (shell.pid !== workspace.shell.pid || shell.start !== workspace.shell.start)) throw Error('HERDR_TARGET');
    const args = [process.execPath, entry, executionId, socket, getPackageDir()];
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
