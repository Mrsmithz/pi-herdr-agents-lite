import type { AgentEvent } from '@earendil-works/pi-agent-core';
import {
  AssistantMessageComponent, formatReadLineRange, getLanguageFromPath, highlightCode, initTheme, renderDiff,
  ToolExecutionComponent, truncateToVisualLines, UserMessageComponent, type ToolRenderers,
} from '@earendil-works/pi-coding-agent';
import { Container, matchesKey, ProcessTerminal, Text, truncateToWidth, TuiMainScreen, type TUI } from '@earendil-works/pi-tui';
import type { ChildRuntime } from './child.ts';
import { paneStatus } from './pane-status.ts';
import type { LaunchRequest } from './launch.ts';

function clean(text: string) {
  return text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, char => char === '\n' ? '\n' : ' ');
}

function shellPreview(text: string) {
  let lastWidth = -1;
  let lines: readonly string[] = [];
  return {
    invalidate() { lastWidth = -1; },
    render(width: number) {
      if (width === lastWidth) return lines;
      const { skippedCount, visualLines } = truncateToVisualLines(text, 5, width);
      const hint = `… ${skippedCount} earlier lines (ctrl+o to expand)`;
      lines = skippedCount ? [truncateToWidth(hint, width), ...visualLines] : visualLines;
      lastWidth = width;
      return lines;
    },
  };
}

function renderers(name: string): ToolRenderers {
  let started: number | undefined;
  let readPath = '';
  return {
    renderCall(args, theme, { expanded, executionStarted }) {
      if (executionStarted) started ??= performance.now();
      const title = name === 'bash' ? '$' : name;
      const fields = new Map(Object.entries(args ?? {}));
      if (name === 'read') {
        readPath = clean(String(fields.get('path') ?? '…'));
        const range = formatReadLineRange(fields.get('offset'), fields.get('limit'));
        return new Text(theme.fg('toolTitle', theme.bold('read ')) + theme.fg('accent', readPath + range), 0, 0);
      }
      const target = [...fields].flatMap(([key, value]) => {
        if (key === 'edits' || key === 'content') return [];
        if ((key === 'path' || key === 'command') && typeof value === 'string') return [value];
        return [`${key}=${JSON.stringify(value)}`];
      }).join(' ');
      const content = fields.get('content');
      const body = typeof content === 'string' ? content : expanded && fields.has('edits') ? JSON.stringify(fields.get('edits'), null, 2) : '';
      const preview = expanded ? body : body.split('\n', 10).join('\n');
      return new Text(theme.fg('toolTitle', theme.bold(clean(title))) + ' ' + theme.fg('accent', clean(target)) +
        (preview ? `\n${theme.fg('toolOutput', clean(preview))}` : ''), 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      const body = new Container();
      if (name === 'read' && !expanded && !context.isError && !isPartial) return body;
      const diff = name === 'edit' && result.details?.diff;
      const text = clean(typeof diff === 'string' ? diff : result.content.map(c => c.type === 'text' ? c.text : '[image]').join('\n')).trimEnd();
      if (text) {
        const lines = text.split('\n');
        const collapsed = !expanded && name !== 'bash' && lines.length > 10;
        const preview = collapsed ? lines.slice(0, 10).join('\n') : text;
        const lang = readPath && !context.isError && getLanguageFromPath(readPath);
        const output = diff ? renderDiff(preview) : lang ? highlightCode(preview, lang).join('\n') :
          theme.fg(context.isError ? 'error' : 'toolOutput', preview);
        const hint = collapsed ? theme.fg('muted', `\n… ${lines.length - 10} more lines (ctrl+o to expand)`) : '';
        body.addChild(new Text(' ', 0, 0));
        body.addChild(name === 'bash' && !expanded ? shellPreview(output) : new Text(output + hint, 0, 0));
      }
      if (started !== undefined && (isPartial || name === 'bash' || (context.durationMs ?? 0) >= 1000)) {
        const start = started;
        const duration = context.durationMs ?? performance.now() - start;
        const clock = new Text('', 0, 0);
        body.addChild({
          invalidate: () => clock.invalidate(),
          render(width) {
            const seconds = ((isPartial ? performance.now() - start : duration) / 1000).toFixed(1);
            clock.setText(theme.fg('muted', `\n${isPartial ? 'Elapsed' : 'Took'} ${seconds}s`));
            return clock.render(width);
          },
        });
      }
      return body;
    },
  };
}

export function transcript(ui: TUI, status?: ReturnType<typeof paneStatus>) {
  const chat = new Container();
  const pending = new Map<string, ToolExecutionComponent>();
  let assistant: AssistantMessageComponent | undefined;
  let expanded = false;
  function tool(id: string, name: string, args: unknown) {
    let row = pending.get(id);
    if (row) row.updateArgs(args);
    else {
      row = new ToolExecutionComponent(name, id, args, { showImages: false }, renderers(name), ui, process.cwd());
      if (expanded) row.setExpanded(true);
      pending.set(id, row);
      chat.addChild(row);
    }
    return row;
  }
  ui.addChild({
    invalidate: () => chat.invalidate(),
    render(width) {
      const lines = chat.render(width);
      if (!status) return lines;
      const footer = status.render(width);
      const gap = Math.max(1, ui.terminal.rows - lines.length - footer.length - 1);
      return [...lines, ...Array<string>(gap).fill(''), ...footer];
    },
  });
  ui.addInputListener(data => {
    if (!matchesKey(data, 'ctrl+o')) return;
    expanded = !expanded;
    for (const row of chat.children) if (row instanceof ToolExecutionComponent) row.setExpanded(expanded);
    ui.requestRender();
    return { consume: true };
  });
  return (event: AgentEvent) => {
    switch (event.type) {
      case 'message_start':
      case 'message_update':
      case 'message_end': {
        const { message } = event;
        if (event.type === 'message_end') status?.record(message);
        if (message.role === 'user' && event.type === 'message_start' && typeof message.content === 'string') {
          chat.addChild(new UserMessageComponent(clean(message.content)));
        }
        if (message.role !== 'assistant') break;
        if (!assistant) {
          assistant = new AssistantMessageComponent(undefined, true);
          chat.addChild(assistant);
        }
        const streaming = event.type !== 'message_end';
        const content = message.content.map(part => part.type === 'text' ? { ...part, text: clean(part.text) } : part);
        assistant.updateContent({ ...message, content, errorMessage: message.stopReason === 'error' ? 'Model request failed' : undefined }, streaming);
        for (const part of content) {
          if (part.type !== 'toolCall') continue;
          const row = tool(part.id, part.name, part.arguments);
          if (!streaming) row.setArgsComplete();
        }
        if (!streaming) assistant = undefined;
        break;
      }
      case 'tool_execution_start': {
        const row = tool(event.toolCallId, event.toolName, event.args);
        row.markExecutionStarted();
        row.updateResult({ content: [], isError: false }, true);
        break;
      }
      case 'tool_execution_update':
        pending.get(event.toolCallId)?.updateResult({ ...event.partialResult, isError: false }, true);
        break;
      case 'tool_execution_end':
        pending.get(event.toolCallId)?.updateResult({ ...event.result, isError: event.isError, durationMs: event.durationMs });
        pending.delete(event.toolCallId);
        break;
      default: return;
    }
    ui.requestRender();
  };
}

export function paneActivity(launch: LaunchRequest, stop: AbortController, contextWindow: number, history: NonNullable<ChildRuntime['history']>) {
  initTheme();
  const ui = new TuiMainScreen(new ProcessTerminal());
  const observe = transcript(ui, paneStatus(launch, contextWindow, history));
  ui.addInputListener(data => {
    if (!matchesKey(data, 'ctrl+c')) return;
    stop.abort();
    return { consume: true };
  });
  ui.start();
  const timer = setInterval(() => ui.requestRender(), 100).unref();
  return {
    observe,
    close() {
      clearInterval(timer);
      try { ui.renderNow(); } finally { ui.stop(); }
    },
  };
}
