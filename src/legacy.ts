import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { extname, isAbsolute, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { getPackageDir } from '@earendil-works/pi-coding-agent';
import { arr, bool, compile, int, nullable, obj, opt, str, type Static, type Validator } from '@earendil-works/pi-schema';
import { identify, observe, supportedPlatform, type Identity } from './identity.ts';

const exec = promisify(execFile);

async function herdr(...args: string[]) {
  const binary = process.env.HERDR_BIN_PATH;
  const command = binary && isAbsolute(binary) && existsSync(binary) ? binary : 'herdr';
  const { stdout } = await exec(command, args, { timeout: 5000 });
  return stdout;
}

const open = { open: true };
const id = str({ minLength: 1 });
const pid = int({ minimum: 1, maximum: 0x7fff_ffff });
const paneInfo = obj({ workspace_id: id, tab_id: id, pane_id: id, terminal_id: id,
  cwd: opt(nullable(str())), foreground_cwd: opt(nullable(str())) }, open);
const paneResult = compile(obj({ pane: paneInfo }, open));
const paneList = compile(obj({ panes: arr(paneInfo) }, open));
const processResult = compile(obj({ process_info: obj({ pane_id: id, shell_pid: pid,
  foreground_processes: arr(obj({ pid, argv: opt(nullable(arr(str()))) }, open)) }, open) }, open));
const workspaceInfo = obj({ workspace_id: id, tab_count: int(), pane_count: int(),
  worktree: opt(nullable(obj({ checkout_path: id, is_linked_worktree: bool() }, open))) }, open);
const workspaceList = compile(obj({ workspaces: arr(workspaceInfo) }, open));
const createdTree = compile(obj({ root_pane: paneInfo, workspace: workspaceInfo,
  worktree: obj({ path: id, branch: id, open_workspace_id: id, is_linked_worktree: bool() }, open) }, open));
const removedTree = compile(obj({ type: id, path: id, workspace_id: id, forced: bool() }, open));

async function query<T>(schema: Validator<T>, ...args: string[]): Promise<T> {
  const response: unknown = JSON.parse(await herdr(...args));
  if (!response || typeof response !== 'object' || !('result' in response) || !schema.check(response.result)) {
    throw Error('HERDR_RESPONSE');
  }
  return response.result;
}

export type Pane = Pick<Static<typeof paneInfo>, 'workspace_id' | 'tab_id' | 'pane_id' | 'terminal_id'>;

function pane(value: Pane, workspace: string): Pane {
  const { workspace_id, tab_id, pane_id, terminal_id } = value;
  if (workspace_id !== workspace) throw Error('HERDR_TARGET');
  return { workspace_id, tab_id, pane_id, terminal_id };
}

function literal(value: string) {
  if (/\p{Cc}/u.test(value)) throw Error('HERDR_ARGUMENT');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function foreground(target: Pane) {
  const { process_info } = await query(processResult, 'pane', 'process-info', '--pane', target.pane_id);
  if (process_info.pane_id !== target.pane_id) throw Error('HERDR_TARGET');
  return process_info;
}

const entry = `${import.meta.dirname}/pane-child${extname(import.meta.filename)}`;

function idle(info: { foreground_processes: { pid: number }[]; shell_pid: number }) {
  return info.foreground_processes.length === 1 && info.foreground_processes[0]?.pid === info.shell_pid;
}

async function newShell(target: Pane) {
  let info = await foreground(target);
  const shell = identify(info.shell_pid);
  // Login-shell startup commands can still own the foreground when Herdr returns a new pane.
  for (let attempt = 0; !idle(info); attempt++) {
    if (attempt >= 20) throw Error('HERDR_BUSY');
    await delay(50);
    info = await foreground(target);
    if (info.shell_pid !== shell.pid || observe(shell) !== 'alive') throw Error('HERDR_TARGET');
  }
  return shell;
}

export async function owns(target: Pane, child: Identity, executionId: string): Promise<boolean> {
  const info = await foreground(target);
  return info.foreground_processes.some(p =>
    p.pid === child.pid && Array.isArray(p.argv) && p.argv[0] === process.execPath &&
    p.argv[1] === entry && p.argv[2] === executionId) && observe(child) === 'alive';
}

export async function createWorkspace(cwd: string, branch: string, base: string) {
  const result = await query(createdTree, 'worktree', 'create', '--cwd', cwd, '--branch', branch, '--base', base,
    '--no-focus', '--trust-repository');
  const tree = result.worktree;
  const target = pane(result.root_pane, result.workspace.workspace_id);
  if (!tree.is_linked_worktree || tree.open_workspace_id !== target.workspace_id || tree.branch !== branch ||
      tree.path !== result.root_pane.cwd || result.workspace.worktree?.checkout_path !== tree.path) {
    throw Error('HERDR_TARGET');
  }
  return { path: tree.path, pane: target, shell: await newShell(target) };
}

export type Workspace = Awaited<ReturnType<typeof createWorkspace>>;

export async function verifyWorkspace({ path, pane: target, shell }: Workspace) {
  const { workspaces } = await query(workspaceList, 'workspace', 'list');
  const workspace = workspaces.find(w => w.workspace_id === target.workspace_id);
  if (workspace?.worktree?.checkout_path !== path || !workspace.worktree.is_linked_worktree ||
      workspace.tab_count !== 1 || workspace.pane_count !== 1) throw Error('HERDR_TARGET');
  const { panes } = await query(paneList, 'pane', 'list');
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
  const result = await query(removedTree, 'worktree', 'remove', '--workspace', pane.workspace_id, '--trust-repository');
  if (result.type !== 'worktree_removed' || result.path !== path || result.workspace_id !== pane.workspace_id ||
      result.forced !== false) throw Error('HERDR_TARGET');
}

const method = obj({ properties: obj({ method: obj({ const: id }, open) }, open) }, open);
const apiSchema = compile(obj({ schemas: obj({ request: obj({ oneOf: arr(method) }, open) }, open) }, open));
const requiredMethods = ['pane.current', 'pane.list', 'pane.split', 'pane.process_info', 'pane.send_input',
  'pane.close', 'pane.report_agent', 'pane.report_metadata', 'pane.release_agent'];

export function supportsPanes(schema: unknown): boolean {
  if (!apiSchema.check(schema)) return false;
  const methods = new Set(schema.schemas.request.oneOf.map(item => item.properties.method.const));
  return requiredMethods.every(name => methods.has(name));
}

export class HerdrUnavailable extends Error {
  readonly code = 'HERDR_UNAVAILABLE';
}

function isWorkspacePane(workspace: string, parent: string | undefined): parent is string {
  if (!parent) return false;
  const match = /^(w[0-9A-HJKMNP-TV-Z]+):p[0-9A-HJKMNP-TV-Z]+$/.exec(parent);
  return match?.[1] === workspace;
}

export async function currentWorkspace() {
  if (!supportedPlatform()) throw new HerdrUnavailable('Legacy Herdr requires Linux or macOS.');
  const parent = process.env.HERDR_PANE_ID;
  if (!parent) throw new HerdrUnavailable('HERDR_PANE_ID is missing. Start Pi inside a Legacy Herdr pane, not a regular terminal or Herdr Core.');
  let failure = 'Cannot read the Legacy Herdr API. Check herdr api schema --json.';
  try {
    if (!supportsPanes(JSON.parse(await herdr('api', 'schema', '--json')))) {
      throw new HerdrUnavailable('The Herdr CLI lacks required pane capabilities. Check herdr --version (tested with Legacy Herdr 0.9.5).');
    }
    failure = 'Cannot reach the current pane. Check herdr pane current --current and the Herdr server connection.';
    const { pane: current } = await query(paneResult, 'pane', 'current', '--current');
    if (current.pane_id !== parent || !isWorkspacePane(current.workspace_id, parent)) {
      throw new HerdrUnavailable('Herdr returned a different pane or workspace. Restart Pi in a fresh Legacy Herdr pane.');
    }
    failure = 'Cannot verify the current pane. Check herdr pane process-info --current on the running server.';
    await foreground(current);
    return current.workspace_id;
  } catch (error) {
    if (error instanceof HerdrUnavailable) throw error;
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'EACCES')) {
      throw new HerdrUnavailable('Cannot execute herdr. Check HERDR_BIN_PATH and the PATH inherited by Pi.');
    }
    throw new HerdrUnavailable(failure);
  }
}

// A custom lifecycle label lets Herdr clear the row on shell return even if both processes die.
function agentArgs(target: Pane, executionId: string) {
  return [target.pane_id, '--source', `lite-${executionId}`, '--agent', 'pi-lite'];
}

export async function showAgent(target: Pane, executionId: string, name: string) {
  const args = agentArgs(target, executionId);
  await herdr('pane', 'report-agent', ...args, '--state', 'working');
  const title = Array.from(name.trim()).slice(0, 80).join('');
  await herdr('pane', 'report-metadata', ...args, '--display-agent', title, '--title', title, '--token', `task=${title}`);
}

export async function releaseAgent(target: Pane, executionId: string) {
  await herdr('pane', 'release-agent', ...agentArgs(target, executionId));
}

export class LegacyPanes {
  readonly workspace: string;
  readonly #parent: string;
  #active = new Set<Pane>();
  #pending = Promise.resolve();

  constructor(workspace: string, parent = process.env.HERDR_PANE_ID) {
    if (!isWorkspacePane(workspace, parent)) throw Error('HERDR_WORKSPACE');
    this.workspace = workspace;
    this.#parent = parent;
  }

  #serialize<T>(operation: () => Promise<T>) {
    const next = this.#pending.then(operation);
    this.#pending = next.then(() => {}, () => {});
    return next;
  }

  async #present(target: Pane) {
    const { panes } = await query(paneList, 'pane', 'list', '--workspace', this.workspace);
    return panes.some(p => p.pane_id === target.pane_id && p.tab_id === target.tab_id &&
      p.terminal_id === target.terminal_id && p.workspace_id === this.workspace);
  }

  create(cwd: string, name: string) {
    return this.#serialize(async () => {
      const { panes } = await query(paneList, 'pane', 'list', '--workspace', this.workspace);
      const parent = panes.find(p => p.pane_id === this.#parent && p.workspace_id === this.workspace);
      if (!parent) throw Error('HERDR_TARGET');
      const siblings = [...this.#active].filter(candidate => panes.some(p => p.tab_id === parent.tab_id &&
        p.pane_id === candidate.pane_id && p.terminal_id === candidate.terminal_id));
      const sibling = siblings[0];
      const direction = sibling && Math.floor(Math.log2(siblings.length)) % 2 === 0 ? 'down' : 'right';
      const created = await query(paneResult, 'pane', 'split', '--pane', sibling?.pane_id ?? parent.pane_id,
        '--direction', direction, '--cwd', cwd, '--no-focus', '--env', 'PI_HERDR_SUBAGENT=1');
      const target = pane(created.pane, this.workspace);
      if (target.tab_id !== parent.tab_id) throw Error('HERDR_TARGET');
      if (sibling) {
        // Split breadth-first instead of repeatedly shrinking the first pane.
        this.#active.delete(sibling);
        this.#active.add(sibling);
      }
      this.#active.add(target);
      await herdr('pane', 'rename', target.pane_id, name).catch(() => {});
      return target;
    });
  }

  async dispatch(target: Pane, executionId: string, socket: string, workspace?: Workspace) {
    if (workspace) {
      if (target !== workspace.pane || target.workspace_id === this.workspace) throw Error('HERDR_TARGET');
      await verifyWorkspace(workspace);
    } else if (!this.#active.has(target) || !await this.#present(target)) throw Error('HERDR_TARGET');
    const shell = workspace?.shell ?? await newShell(target);
    const args = [process.execPath, entry, executionId, socket, getPackageDir()];
    await herdr('pane', 'run', target.pane_id, args.map(literal).join(' '));
    return shell;
  }

  async retained(target: Pane, shell: Identity) {
    if (target.workspace_id !== this.workspace || target.pane_id === this.#parent || !await this.#present(target)) return 'absent';
    const info = await foreground(target);
    if (info.shell_pid !== shell.pid || observe(shell) !== 'alive') return 'changed';
    return idle(info) ? 'idle' : 'busy';
  }

  async reclaim(target: Pane, shell: Identity, check: () => void) {
    if (await this.retained(target, shell) !== 'idle') throw Error('UNSAFE_PANE');
    check();
    await herdr('pane', 'close', target.pane_id);
  }

  async close(target: Pane, shell: Identity) {
    if (!await this.#serialize(async () => this.#active.delete(target))) return false;
    // Prompt hooks can own the foreground briefly after the child exits. Don't block other splits.
    for (const wait of [0, 50, 100, 200, 400, 800, 1000]) {
      if (wait) await delay(wait);
      const status = await this.retained(target, shell);
      if (status === 'absent') return true;
      if (status === 'changed') return false;
      if (status === 'busy') continue;
      await herdr('pane', 'close', target.pane_id);
      return true;
    }
    return false;
  }
}
