import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { files, refuse, save, storageRoot, validId, type Execution, type RecordData } from './execution.ts';
import { checkout, digest } from './history.ts';
import type { LaunchRequest } from './launch.ts';
import { createWorkspace, removeWorkspace, verifyWorkspace, type Workspace } from './legacy.ts';

export interface RepositoryAccess {
  sessionId: string;
  trustedRepository?: string;
}

type Reservation = Required<Execution> & { sessionId: string; repository: string; branch: string; base: string };
export type Managed = Reservation & Workspace & { identity: ReturnType<typeof checkout> };
type Stored = Reservation | Managed;

function git(cwd: string, ...args: string[]) {
  try {
    return execFileSync('git', ['--no-lazy-fetch', '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
    }).replace(/\n$/, '');
  } catch {
    refuse('WORKTREE_GIT_ERROR');
  }
}

function trusted(access: RepositoryAccess) {
  const root = access.trustedRepository;
  if (!root || !access.sessionId.trim() || process.env.GIT_DIR || process.env.GIT_WORK_TREE ||
      process.env.GIT_INDEX_FILE || process.env.GIT_COMMON_DIR || realpathSync(root) !== root ||
      git(root, 'rev-parse', '--show-toplevel') !== root) refuse('REPOSITORY_NOT_TRUSTED');
  return root;
}

function location(id: string) {
  if (!validId(id)) refuse('INVALID_WORKTREE_ID');
  return join(storageRoot(), 'worktrees', `${id}.json`);
}

function store(tree: Stored) {
  save(location(tree.worktreeId), { tree, checksum: digest(JSON.stringify(tree)) });
}

function load(id: string): Stored {
  const path = location(id);
  if (!existsSync(path)) refuse('WORKTREE_NOT_FOUND');
  try {
    const { tree, checksum } = JSON.parse(readFileSync(path, 'utf8'));
    if (tree.worktreeId !== id || checksum !== digest(JSON.stringify(tree))) refuse('INVALID_WORKTREE_RECORD');
    return tree;
  } catch {
    refuse('INVALID_WORKTREE_RECORD');
  }
}

export function verifyCheckout(tree: Managed) {
  const { path, repository, branch, identity } = tree;
  const now = checkout(path);
  if (!identity.git || !now.head || realpathSync(path) !== path || now.directory !== identity.directory ||
      now.git !== identity.git || git(path, 'rev-parse', '--show-toplevel') !== path ||
      git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir') !==
      git(repository, 'rev-parse', '--path-format=absolute', '--git-common-dir') ||
      git(path, 'symbolic-ref', 'HEAD') !== `refs/heads/${branch}`) refuse('CHECKOUT_CHANGED');
}

export async function createManaged(request: NonNullable<LaunchRequest['worktree']>, cwd: string,
  ids: Execution, access: RepositoryAccess): Promise<Managed> {
  const repository = trusted(access);
  if (git(cwd, 'rev-parse', '--show-toplevel') !== repository) refuse('REPOSITORY_NOT_TRUSTED');
  const { branch } = request;
  git(repository, 'check-ref-format', '--branch', branch);
  if (git(repository, 'for-each-ref', '--format=%(refname)', `refs/heads/${branch}`)) refuse('BRANCH_EXISTS');
  const base = git(repository, 'rev-parse', '--verify', '--end-of-options', `${request.base}^{commit}`);
  const reservation = { ...ids, worktreeId: randomUUID(), sessionId: access.sessionId, repository, branch, base };
  mkdirSync(join(storageRoot(), 'worktrees'), { recursive: true, mode: 0o700 });
  store(reservation);
  const workspace = await createWorkspace(repository, branch, base);
  const tree = { ...reservation, ...workspace, identity: checkout(workspace.path) };
  store(tree);
  verifyCheckout(tree);
  if (tree.identity.head !== base) refuse('CHECKOUT_CHANGED');
  return tree;
}

function owned(id: string, access: RepositoryAccess) {
  const tree = load(id);
  if (tree.sessionId !== access.sessionId) refuse('SESSION_MISMATCH');
  if (tree.repository !== trusted(access)) refuse('REPOSITORY_NOT_TRUSTED');
  if (!('pane' in tree)) refuse('ORPHANED_WORKTREE');
  return tree;
}

function execution(tree: Managed) {
  const store = files(tree.executionId);
  const data = store.load(tree.sessionId);
  if (data.worktreeId !== tree.worktreeId || data.assignmentId !== tree.assignmentId || data.cwd !== tree.path ||
      data.checkout.directory !== tree.identity.directory || data.checkout.git !== tree.identity.git ||
      (data.pane && data.pane.terminal_id !== tree.pane.terminal_id)) refuse('ORPHANED_WORKTREE');
  store.assertLatest();
  if (data.state === 'finished') store.result(data);
  return data;
}

export async function resumeManaged(prior: RecordData, successor: string, access: RepositoryAccess) {
  const tree = owned(prior.worktreeId!, access);
  if (tree.executionId !== prior.executionId) refuse('SUPERSEDED');
  execution(tree);
  await verifyWorkspace(tree);
  verifyCheckout(tree);
  files(prior.executionId).claim(successor);
  tree.executionId = successor;
  store(tree);
  return tree;
}

export function listWorktrees(access: RepositoryAccess) {
  const repository = trusted(access);
  const dir = join(storageRoot(), 'worktrees');
  if (!existsSync(dir)) return [];
  const entries = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    const tree = load(file.slice(0, -5));
    if (tree.repository !== repository || tree.sessionId !== access.sessionId) continue;
    let state: 'active' | 'retained' | 'uncertain' | 'orphaned' = 'orphaned';
    if ('pane' in tree) {
      try {
        verifyCheckout(tree);
        const data = execution(tree);
        state = data.state === 'finished' ? 'retained' : data.state === 'uncertain' ? 'uncertain' : 'active';
      } catch {
        state = 'orphaned';
      }
    }
    const { worktreeId, assignmentId, executionId, branch, base } = tree;
    entries.push({ worktreeId, assignmentId, executionId, branch, base, path: 'path' in tree ? tree.path : undefined, state });
  }
  return entries;
}

function safeToRemove(tree: Managed) {
  verifyCheckout(tree);
  const { path, shell } = tree;
  const admin = git(path, 'rev-parse', '--absolute-git-dir');
  const flags = ['locked', 'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START',
    'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock', 'HEAD.lock'];
  if (flags.some(file => existsSync(join(admin, file)))) refuse('WORKTREE_LOCKED');
  if (readFileSync(`/proc/${shell.pid}/task/${shell.pid}/children`, 'utf8').trim()) refuse('WORKTREE_BUSY');
  if (git(path, 'status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=all', '--ignore-submodules=none') ||
      git(path, 'clean', '--dry-run', '-d', '-x') ||
      git(path, 'ls-files', '-v', '--stage', '-z').split('\0').some(line => line && !/^H (100644|100755|120000) /.test(line))) {
    refuse('WORKTREE_DIRTY');
  }
}

export async function removeWorktree(id: string, access: RepositoryAccess & {
  authorizeRemoval?(target: { worktreeId: string; path: string; branch: string }): Promise<boolean>;
}) {
  const tree = owned(id, access);
  const { path, branch, executionId } = tree;
  if (execution(tree).state !== 'finished') refuse('WORKTREE_BUSY');
  verifyCheckout(tree);
  if (await access.authorizeRemoval?.({ worktreeId: id, path, branch }) !== true) refuse('REMOVAL_NOT_AUTHORIZED');
  await verifyWorkspace(tree);
  if (tree.sessionId !== access.sessionId || tree.repository !== trusted(access)) refuse('SESSION_MISMATCH');
  if (execution(tree).state !== 'finished') refuse('WORKTREE_BUSY');
  safeToRemove(tree);
  // Resume and removal compete for the same exclusive successor slot. Never retry an ambiguous mutation.
  files(executionId).claim('removed');
  await removeWorkspace(tree);
  if (existsSync(path) || !git(tree.repository, 'rev-parse', '--verify', `refs/heads/${branch}`)) refuse('REMOVAL_UNCONFIRMED');
  unlinkSync(location(id));
}
