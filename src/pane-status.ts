import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { calculateContextTokens, estimateTokens, getMarkdownTheme, getSettingsListTheme } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { LaunchRequest } from './launch.ts';

function tokens(n: number) {
  if (n < 1000) return String(n);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
}

export function paneStatus(launch: LaunchRequest, contextWindow: number, history: AgentMessage[]) {
  const { label, description: dim } = getSettingsListTheme();
  const { bold } = getMarkdownTheme();
  const model = launch.model.slice(launch.model.indexOf('/') + 1);
  const right = `${model} • ${launch.thinking}`;
  const count = launch.tools.length;
  const badge = ` ${label(bold(`[${launch.name}]`), true)}${dim(` — ${count} tool${count === 1 ? '' : 's'}`)}`;
  const cwd = process.cwd().replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ');
  let input = 0, output = 0, read = 0, write = 0, context = 0;
  function record(message: AgentMessage) {
    if (message.role === 'assistant') {
      if (message.stopReason === 'aborted' || message.stopReason === 'error') return;
      const usage = message.usage;
      input += usage.input;
      output += usage.output;
      read += usage.cacheRead;
      write += usage.cacheWrite;
      const measured = calculateContextTokens(usage);
      if (measured > 0) {
        context = measured;
        return;
      }
    }
    context += estimateTokens(message);
  }
  history.forEach(record);
  return {
    record,
    render(width: number) {
      if (width < 1) return [];
      const left = [input && `↑${tokens(input)}`, output && `↓${tokens(output)}`,
        read && `R${tokens(read)}`, write && `W${tokens(write)}`,
        contextWindow > 0 && `${(context * 100 / contextWindow).toFixed(1)}%/${tokens(contextWindow)}`,
      ].filter(Boolean).join(' ');
      const gap = width - visibleWidth(left) - visibleWidth(right);
      const stats = gap > 0 ? [left + ' '.repeat(gap) + right] : [left, right];
      const spinner = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[Math.floor(performance.now() / 100) % 10];
      const border = `── ${spinner} Working `;
      return [truncateToWidth(badge, width),
        label(truncateToWidth(border + '─'.repeat(Math.max(0, width - visibleWidth(border))), width), true),
        ...[cwd, ...stats].map(line => dim(truncateToWidth(line, width)))];
    },
  };
}
