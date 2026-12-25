# pi-herdr-agents-lite

A Pi extension in development for running one-shot agents in visible Legacy Herdr panes on Linux and macOS.

**Status: early implementation.** The package is private and has no installable Pi entry point yet. The [planning map](https://github.com/Mrsmithz/pi-herdr-agents-lite/issues/1) tracks the design and release checks. macOS verification is deferred.

## Scope

The caller supplies a task, an exact provider and model, a supported thinking level and an explicit tool allowlist. The host will enforce those choices, supervise the child, manage optional isolated worktrees and deliver results. The caller decides when to delegate, how many agents to run and whether to accept their work.

Pi tools and a versioned API will share one execution engine built on `pi-agent-core` and `pi-ai`. The project is independent of dstack, pi-herdr-agents and Maestro.

## Run the child execution checks

Use Node.js 24.19.0 with Corepack. From the repository root, run:

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm check
corepack pnpm test
```

The tests run the Pi agent loop with an in-memory provider. They need no provider credentials or running Herdr server.

`runChild` in `src/child.ts` runs one task inside the caller's process. The host supplies a trusted model, credential, transport and tool factory separately from the launch request. This first version supports the standard OpenAI-compatible chat completions format. It rejects worktree requests until the supervisor can create and verify a checkout.

A returned report is model output. It does not prove child process termination or task acceptance. Tool selection restricts which callbacks Pi can invoke. It does not sandbox shell commands.

[MIT license](LICENSE)
