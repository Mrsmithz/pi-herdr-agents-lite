// Scripted stand-in for one Pi child. No credentials, providers or external work.
import { existsSync, appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { admitNotification, alive, birth, load, root, save } from './fixture.ts';

const id = process.argv[2];
const spec = load(id);
if (spec.id !== id || spec.cwd !== process.cwd() || spec.pane !== process.env.HERDR_PANE_ID) throw Error('wrong target');
const history = spec.previous ? load(`${spec.previous}-checkpoint`).notifications : [];
const step = spec.previous ? load(`${spec.previous}-checkpoint`).step + 1 : 1;
const checkpoint = () => save(`${id}-checkpoint`, { step, notifications: history, assignment: spec.assignment });
appendFileSync(`${root}/starts`, `${id}\n`);
checkpoint();
save(`${id}-ready`, { id, pane: spec.pane, pid: process.pid, start: birth(process.pid), step });
console.log('ready', id);
const deadline = Date.now() + 25_000;
while (Date.now() < deadline) {
  if (!alive(spec.owner) || birth(spec.owner) !== spec.ownerStart) {
    checkpoint();
    save(`${id}-parent-lost`, true);
    break;
  }
  if (existsSync(`${root}/${id}-command.json`)) {
    const action = load(`${id}-command`);
    if (action === 'crash') process.exit(42);
    if (action === 'blocked') {
      for (const ms of [0, 59_999, 60_000, 120_000, 180_000, 240_000, 300_000]) {
        if (admitNotification(history, ms)) save(`${id}-notice-${history.length}`, { id, seq: history.length, ms });
      }
    }
    checkpoint();
    save(`${id}-result`, { id, seq: history.length + 1, outcome: action,
      report: action === 'blocked' ? 'Need input: which file?' : 'x'.repeat(65536) });
    // Allow observation of output before exit, independently of shell/pane status.
    if (action === 'completed') {
      while (!existsSync(`${root}/${id}-release.json`) && Date.now() < deadline) await delay(20);
    }
    break;
  }
  await delay(35);
}
