# pi-herdr-agents-lite

A planned Pi extension for running one-shot agents in visible Legacy Herdr panes on Linux and macOS.

**Status: design and offline validation.** There is no installable package yet. The [planning map](https://github.com/Mrsmithz/pi-herdr-agents-lite/issues/1) tracks the decisions and evidence required before implementation.

## Scope

The caller supplies a task, an exact provider and model, a supported thinking level and an explicit tool allowlist. The host will enforce those choices, supervise the child, manage optional isolated worktrees and deliver results. The caller decides when to delegate, how many agents to run and whether to accept their work.

Pi tools and a versioned API will share one execution engine built on `pi-agent-core` and `pi-ai`. The project is independent of dstack, pi-herdr-agents and Maestro.

## Validation

Use fake providers and disposable repositories to test request enforcement, process ownership, interruption and resumption, cancellation, worktree preservation and result delivery across reloads. Compare startup and resource usage on both target platforms before claiming savings.

[MIT license](LICENSE)
