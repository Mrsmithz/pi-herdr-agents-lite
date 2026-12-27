import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { Host } from './api.ts';

type Row = Pick<ReturnType<Host['list']>[number], 'name' | 'model' | 'thinking' | 'state' | 'startedAt'>;
const key = 'pi-herdr-agents-lite';

function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
}

export function renderAgents(rows: Row[], width: number, now = Date.now()) {
  if (!rows.length || width < 1) return [];
  const active = rows.filter(row => row.state === 'running' || row.state === 'starting').length;
  const counts = [active && `${active} active`, active < rows.length && `${rows.length - active} open`].filter(Boolean).join(' · ');
  const accent = active ? '\x1b[38;2;77;163;255m' : '\x1b[38;2;214;158;46m';
  const paint = (s: string) => `${accent}${s}\x1b[0m`;
  const inner = Math.max(0, width - 2);
  const title = '─ Subagents ';
  const suffix = ` ${counts} ─`;
  const fill = '─'.repeat(Math.max(0, inner - title.length - suffix.length));
  const lines = [paint(('╭' + (title + fill + suffix).slice(0, inner) + '╮').slice(0, width))];
  for (const row of rows) {
    const label = row.state === 'uncertain' ? row.state : `${row.state}…`;
    const model = row.model.slice(row.model.indexOf('/') + 1);
    const runtime = ` ${model}|${row.thinking} · ${label} `;
    const right = visibleWidth(runtime) + 12 <= inner ? runtime : truncateToWidth(` ${label} `, inner);
    const space = inner - visibleWidth(right);
    const left = truncateToWidth(` ${elapsed(now - row.startedAt)}  ${row.name} `, space);
    lines.push(paint('│') + left + ' '.repeat(space - visibleWidth(left)) + right + (width > 1 ? paint('│') : ''));
  }
  lines.push(paint(('╰' + '─'.repeat(inner) + '╯').slice(0, width)));
  return lines;
}

export function watchAgents(ctx: ExtensionContext, host: Pick<Host, 'subscribe' | 'result'>, active: ReturnType<Host['list']>) {
  const rows = new Map<string, Row>(active.map(row => [row.executionId, row]));
  let timer: NodeJS.Timeout | undefined;
  let refresh: (() => void) | undefined;
  function clear() {
    clearInterval(timer);
    timer = undefined;
    refresh = undefined;
  }
  function update() {
    if (!rows.size) {
      clear();
      ctx.ui.setWidget(key, undefined);
    } else if (refresh) {
      refresh();
    } else {
      ctx.ui.setWidget(key, tui => {
        clear();
        refresh = () => tui.requestRender();
        timer = setInterval(refresh, 1000).unref();
        return {
          invalidate() {},
          render: width => renderAgents([...rows.values()], width),
          dispose: clear,
        };
      }, { placement: 'aboveEditor' });
    }
  }
  if (rows.size) update();
  const unsubscribe = host.subscribe(({ executionId, state }) => {
    if (state === 'finished') rows.delete(executionId);
    else {
      const row = rows.get(executionId) ?? host.result(executionId);
      rows.set(executionId, { ...row, state });
    }
    update();
  });
  return () => {
    unsubscribe();
    clear();
    if (rows.size) ctx.ui.setWidget(key, undefined);
  };
}
