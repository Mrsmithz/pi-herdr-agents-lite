import { files, live, recordsFor, refuse, type RecordData } from './execution.ts';
import { currentWorkspace, HerdrUnavailable, LegacyPanes } from './legacy.ts';
import { codingTools } from './launch.ts';
import { paneTools } from './pane-tools.ts';

const recovery = {
  'pane creation': 'Check Herdr pane.list and pane.split support and inspect the workspace for an extra split.',
  dispatch: 'Check the pane shell and pane.run support. Dispatch may have succeeded.',
  receipt: 'Check child startup, the Node executable and the private socket.',
  ownership: 'Check foreground process visibility and the original pane identity.',
  readiness: 'Check the child checkout, tool binaries and Pi installation.',
  execution: 'Inspect child output and any file changes before deciding whether to resume.',
  exit: 'Confirm the original child exited before continuing.',
  'shell release': 'Check for a surviving shell command before continuing.',
};

export function diagnostic(record: RecordData) {
  const stage = record.stage ?? 'recovery';
  const hint = record.stage ? recovery[record.stage] : 'Check parent and child ownership.';
  return { stage, message: `${stage}${record.pane ? ` (${record.pane.pane_id})` : ''}: ${hint} Recheck agent_result; never blindly relaunch.` };
}

export async function health(cwd: string, active: string[]) {
  const tools = codingTools.filter(name => active.includes(name));
  const create = await paneTools(tools);
  const missing = tools.filter(name => !create(name, cwd)).map(name =>
    name === 'find' ? 'fd or fdfind' : name === 'grep' ? 'rg' : '/bin/bash or mkfifo');
  try { return { workspace: await currentWorkspace(), tools, missing }; }
  catch (error) { return { error: error instanceof HerdrUnavailable ? error.message : 'Check Legacy Herdr.', tools, missing }; }
}

export async function retainedPanes(sessionId: string, current: () => void, closeId?: string) {
  const panes = new LegacyPanes(await currentWorkspace());
  current();
  const records = closeId ? [files(closeId).load(sessionId)] : recordsFor(sessionId);
  const results = [];
  for (const record of records) {
    const { executionId, pane, shell } = record;
    const store = files(executionId);
    if (!record.cleanupPending || !pane || !shell || record.worktreeId || record.state !== 'finished' ||
        live.has(store.record) || store.result(record).outcome === 'failed') continue;
    const status = await panes.retained(pane, shell);
    if (status === 'absent') continue;
    if (closeId) {
      await panes.reclaim(pane, shell, current);
      record.cleanupPending = false;
      store.checkpoint(record);
    }
    results.push(`${executionId} · ${pane.pane_id} · ${closeId ? 'closed' : status}`);
  }
  if (closeId && !results.length) refuse('UNSAFE_PANE');
  return results;
}
