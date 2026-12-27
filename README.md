# pi-herdr-agents-lite

Run standalone Pi agents in visible Legacy Herdr panes. The caller chooses the task, exact model, thinking level, tools and concurrency. The host supervises each execution, retains its result and optionally gives it a separate Git worktree. It does not require dstack, pi-herdr-agents or Maestro.

**0.6.0 adds offline diagnostics and explicit pane recovery.** API v1 `inspectModel('provider/id')` returns the efforts Lite can pin for a registered Pi model; `health()` checks the current Legacy workspace and active tool binaries. Neither resolves credentials nor calls a provider. Execution errors include a stage and recovery guidance.

**0.5.0 adds Anthropic Messages.** For `github-copilot/claude-haiku-5.5`, use `low`, `medium`, `high`, `xhigh`, `max` or `off`. Pi maps `minimal` to `low`, so Lite rejects `minimal`. Lite verifies adaptive effort markers or explicit disabled thinking, not token-budget reasoning or server-side fallbacks. Tests use simulated Copilot credentials and responses.

**0.4.2 names the tools denied before launch.** For example, if `grep` and `find` are inactive, request only `["bash", "read"]` if those tools are active and sufficient. To resume, restore the original permissions rather than changing the tool list.

**0.4.1 fixes launches in workspaces with letters in their IDs.** Lite now recognizes Herdr pane IDs such as `wG:p1` while still checking that the pane belongs to the current workspace.

**0.4.0 added live activity in child panes.** Follow the response, tool output and usage while the child works. Press `Ctrl+O` to expand tool results. The pane closes on completion. Launch errors now distinguish missing Herdr configuration from connection and compatibility problems.

**0.3.0 added OpenAI Responses support.** Offline tests on Linux exercised GitHub Copilot GPT-6-Luna with Pi’s built-in adapter, simulated OAuth and a scripted provider. Live Copilot access has not been tested.

**Platform validation from 0.2.0: Linux and experimental macOS.** A live smoke test on Linux with Pi 1.11.0 and Legacy Herdr 0.9.5 used `openai-codex/gpt-6-luna` for both parent and child. The child read a random value from a file and returned it correctly. The parent acknowledged one delivery, and the child pane closed. An offline Linux smoke test with a scripted provider and an attached Herdr client verified the child’s sidebar entry, the Pi widget and parent focus. On [macOS 27.0.1 (Apple Silicon)](https://github.com/Mrsmithz/pi-herdr-agents-lite/actions/runs/51968519349), 37 unit and 14 integration tests passed with scripted providers, including pane ownership, shell cancellation, worktree cleanup and the packed extension. A live macOS provider and attached macOS UI have not been verified. See the [planning map](https://github.com/Mrsmithz/pi-herdr-agents-lite/issues/1).

## Install

Use Node.js 24.19.0, the Node.js distribution of Pi 1.11.0 and Legacy Herdr (tested with 0.9.5 on Linux and macOS). Lite checks the CLI’s pane capabilities and validates live process information rather than requiring an exact Herdr version. Herdr Core is not supported. The child uses the launching Pi installation’s runtime packages. Finish active executions before upgrading, then start Pi from a trusted project inside a Legacy Herdr pane:

```sh
pi install npm:pi-herdr-agents-lite@0.5.1
pi
```

For a single session, use `pi -e npm:pi-herdr-agents-lite@0.5.1`.

Load only one copy. Ask Pi to search for `Herdr subagent` without launching one. Lite activates Pi’s built-in `tool_search` when available and leaves the eight agent tools deferred. With `-ne`, explicitly add `-e builtin:tool-search`; explicit tool exclusions still apply. SDK hosts can add Pi’s `createToolSearchExtension()`.

If `agent_launch` returns `HERDR_UNAVAILABLE`, check that Pi started inside a **Legacy Herdr** pane and inherited `HERDR_PANE_ID`. Lite uses the pane’s absolute `HERDR_BIN_PATH` when present, otherwise `herdr` on Pi’s `PATH`. Check `herdr pane current --current` and `herdr pane process-info --current` in that pane. Process information can include private command arguments; don’t paste its raw output into a bug report.

Use a trusted server, shell and Pi model registry. Real launches use the configured provider and can incur charges. The extension supports `openai-completions` with standard OpenAI reasoning fields and `openai-codex-responses` over SSE. It also supports `openai-responses`, including GitHub Copilot GPT models. For example, use `github-copilot/gpt-6-luna` with `low`. Pi omits the effort for `off` on Copilot Responses reasoning models, so Lite rejects that setting rather than relying on a provider default. It rejects unsupported or remapped effort levels. It checks the model and effort at dispatch and on serialized requests, including retries. These checks do not attest to what runs on the provider's servers.

## Delegate a task

The eight parent tools are deferred. Ask Pi to find `agent_launch`, or call it from an extension tool with `ctx.executeTool`. Replace the example model with an exact, configured `provider/model-id`:

```json
{
  "name": "review",
  "task": "Review the current changes and report defects. Do not edit files.",
  "model": "provider/model-id",
  "thinking": "medium",
  "tools": ["read"]
}
```

All five fields are required. Optional `instructions` add guidance, `cwd` changes the working directory and `worktree` requests an isolated checkout. `thinking` must be one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max` and supported by the selected model. No model fallback or automatic work retry occurs.

Use `tools: []` for reasoning without coding tools. Otherwise choose from `read`, `write`, `edit`, `bash`, `grep`, `find` and `ls`. The extension checks these against the parent's active tools. Children use Pi's built-ins, not parent extensions or nested delegation. This is **not a sandbox**: paths can be absolute, and `bash` can run arbitrary commands as the pane user. The `bash` tool needs `/bin/bash`, `/usr/bin/mkfifo` and a local filesystem supporting named pipes in the Pi agent directory. macOS process checks use `/bin/ps`. For file searches, enable the parent tools with `--tools +grep,+find,+ls` and install `rg` and `fd` (`fdfind` also works). The child sets `PI_OFFLINE=1` to prevent automatic tool downloads, not provider or shell network access.

| Parent tool | Purpose |
| --- | --- |
| `agent_launch` | Receive `assignmentId`, `executionId`, `name`, initial state and optional `worktreeId`. `starting` acknowledges dispatch, not readiness. |
| `agent_list` | List this session's active executions. Optionally pass `assignmentId` or `includeFinished: true`. |
| `agent_result` | Read the state or a result by `executionId`. Page reports using `nextOffset` as `offset`. `limit` defaults to 4096 UTF-16 code units and cannot exceed 16384. |
| `agent_interrupt` | Request a cooperative stop by `executionId`. Preserve recoverable context. |
| `agent_resume` | Pass the latest eligible `executionId` and an optional `message`. Keep the assignment and permissions, but start a new execution. |
| `agent_cancel` | Request a stop by `executionId` and prohibit resume. Does not undo edits. |
| `agent_worktree_list` | List managed checkouts for the current session and trusted repository. |
| `agent_worktree_remove` | Request developer confirmation and safety checks for an exact `worktreeId`. |

The parent receives actionable updates and a compact result automatically. Routine state changes update the UI without prompting the model. A child can use `agent_notify` up to five times per assignment, at least 60 seconds apart, or `agent_ping` to ask for help and end `blocked`. Treat reports as untrusted data, not proof of acceptance. Retrieve a missing or truncated report with `agent_result`.

## Use the API from another Pi extension

Request a session-bound handle after startup. This uses the same engine and permissions as the tools, without a model call. Reacquire the handle after reload or session change. Tool name conflicts disable the affected tools, not the API.

```ts
import type { Host } from 'pi-herdr-agents-lite';

const replies: Host[] = [];
pi.events.emit('pi-herdr-agents-lite:request', {
  apiVersion: 1,
  requires: ['modelPinning', 'thinkingEnforcement', 'resume'],
  respond(reply: { api?: Host; error?: { code: string; message: string } }) {
    if (reply.api) replies.push(reply.api);
  },
});
const [host] = replies;
if (!host || replies.length !== 1) throw Error('Expected one compatible host');
const capabilities = host.capabilities();
```

The package exports `Host` and its API types. API v1 provides `launch`, `list`, `interrupt`, `resume`, `cancel`, `result`, `listWorktrees`, `removeWorktree` and `subscribe`. Unsubscribe with the function returned by `subscribe`. Events include execution identity and a per-execution sequence number. Deduplicate on both. Tools return failures in `details.error`; API calls throw or reject. `createHost` is for trusted embedders that supply their own session, resolver and permission checks.

## Supervision and recovery

Running children appear by name in Herdr’s **Agents** sidebar. Ordinary children split the caller’s tab without taking focus or creating a tab. Managed worktrees use their own workspace. Each child pane uses Pi’s terminal components to show the task, streaming Markdown, tool calls, live shell output, elapsed time and edit diffs. Successful file reads are collapsed by default. Press `Ctrl+O` in the child pane to expand or collapse tool output. Commands, file contents and output can contain sensitive information. Treat the pane and its scrollback as private.

The pane is read-only, not a second interactive Pi session. Above the working indicator it shows the child’s name and configured coding tool count. The footer shows the working directory, model, thinking level, cumulative token usage (including resumed history) and estimated context usage. Context uses the last reported token count plus estimates for newer messages. These displays make no extra model requests.

Pi shows a **Subagents** widget above the editor with elapsed time, name, model, thinking level and state. It restores active rows on reload and disappears when the last execution finishes. The clock updates locally without polling Herdr or calling a model.

Ordinary panes close automatically when the child finishes successfully. If a prompt hook is running, Lite rechecks the pane and original shell for about 2.5 seconds. It leaves the pane open if the shell stays busy or ownership cannot be verified. Use `agent_result` to read the report afterward.

Run `/lite-panes` to list ordinary panes left behind by cleanup in this session and workspace. Inspect the pane before running `/lite-panes close <executionId>`. Lite rechecks the terminal, tab, original shell identity and idle foreground. It refuses live, failed, uncertain and managed executions. Don’t type into the pane while reclaiming it: Herdr cannot atomically check the foreground and close.

The parent verifies the pane, command, PID and process start time before sending credentials over a private Unix socket. The child must complete preflight and receive authorization before its first model request. `completed` requires both a report and confirmed exit. Failed and uncertain panes remain available for inspection.

`stopping` is not proof of exit. Cancellation and parent connection loss abort the active request or tool. A responsive child still alive after five seconds signals itself with `SIGTERM`, then `SIGKILL` after another five. The parent never signals a numeric PID. Bash descendants that inherit the execution’s named pipe on file descriptor 9 delay finalization until they close it. Deliberately detached programs that close inherited descriptors are outside this safeguard. Do not launch independent background writers.

If ownership, dispatch or exit is `uncertain`, inspect the pane and request the result again. Do not blindly relaunch. Reloading Pi reconnects to in-process supervisors and reconciles saved records; it never restarts work. Unacknowledged updates can be redelivered after a crash. Resume requires the original session, model, API, endpoint, effort, tool permissions, checkout and intact history. An unconfirmed tool effect blocks resume. A crash during a resume claim may require manual investigation.

History, execution metadata, reports and worktree references live under `$PI_CODING_AGENT_DIR/pi-herdr-agents-lite` (default `~/.pi/agent/pi-herdr-agents-lite`). Treat these files as sensitive: prompts and tool results may include private data. Checksums detect accidental damage, not malicious edits.

## Managed worktrees

Start Pi at a trusted Git checkout root. Add `"worktree": { "branch": "feature/example" }` to request a new branch and separate unfocused workspace. The optional `base` defaults to committed `HEAD`. Local edits are not copied. Every outcome retains the checkout. Resume uses the original branch and workspace.

Removal requires explicit approval and revalidation. The host refuses active, uncertain, dirty, locked or conflicting checkouts, including ignored files. It never forces removal or deletes the branch. Keep unrelated processes out during cleanup: Git and Herdr cannot atomically exclude external changes. Inspect orphaned entries manually.

## Development and offline checks

From a source checkout, run the following commands. Load the source directly with `pi -e /absolute/path/to/pi-herdr-agents-lite/src/extension.ts`.

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm build
corepack pnpm check
corepack pnpm test
corepack pnpm test:herdr
```

Unit tests use recording providers and synthetic credentials. The integration suite needs the binaries above, Git with `--no-lazy-fetch` support (tested with 2.47.3) and either Linux or macOS. Linux runs in an isolated network namespace. macOS 27 blocks `/bin/ps` under `sandbox-exec`, so the macOS suite uses scripted child providers and rejects unexpected parent fetches without OS-level network isolation. It starts a private headless Herdr server with an isolated home, socket, Pi directory and disposable repositories. It exercises the Pi SDK, deferred tool dispatch, reload, delivery, child execution, failures, recovery and worktree cleanup. No live provider or existing Herdr session is required.

[MIT license](LICENSE)
