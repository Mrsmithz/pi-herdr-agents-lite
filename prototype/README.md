# Disposable Legacy Herdr supervision probe — do not merge

Question: can a headless Legacy Herdr 0.9.5 instance host two simultaneous agents without changing server focus, and provide enough evidence to reconcile their work and protect retained checkouts?

Use Node 24.19.0, Corepack, Git, Herdr 0.9.5 (protocol 22, schema 1) and `ps`. From the branch root:

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm test
```

The launcher creates a private `/tmp` directory, supplies a clean environment, and runs the test inside a Linux network namespace or macOS per-process network sandbox. Linux first tries unprivileged namespaces, then noninteractive `sudo` for namespace creation only with privileges dropped before running Node. The server uses a private Unix socket and a fresh HOME. No access to a running user's Herdr session is needed. Run only with the supplied launcher. Test teardown removes the scratch environment, **not** a production worktree policy.

A manual push of the chosen commit to `refs/heads/validate/supervision` requests hosted Linux and Apple Silicon validation. The workflow verifies the upstream release checksums before execution. Look for `.run/environment.json` and `.run/results.json` locally, or `supervision-*` artifacts in CI. The workflow stays off main.

## What is real

Server, tabs, panes, focus reported by the server, process discovery, shell commands and process exit, filesystem checkpoints, a disposable Git repository, a managed linked checkout, and actual safe-path removal via Herdr. Only the scratch repository is trusted. The fixture asks Herdr to create the worktree from committed HEAD while the primary checkout is dirty.

## What is simulated

`child.ts` substitutes for Pi. It writes readiness and result records in the private fixture directory. Lost acknowledgement means deliberately discarding dispatch output, not breaking the socket. The host reload experiment uses saved records and separate processes for deduplication, not a live Pi extension reload. Notification times use a synthetic clock. Parent loss is a real process exit with a synthetic owner. The worktree safety checks are caller-side restrictions, **not** assumed Herdr guarantees. Tests exercise a cooperative stop, not forcible escalation or arbitrary subprocess trees.

A server focus flag does not establish visible client behavior. Process start time (`/proc` ticks or macOS `ps` plus UUID and pane membership) does not provide race-free signaling. This is not evidence for arbitrary commands, untrusted checkouts, concurrent removal, all crash windows, or exactly-once delivery. Interface parity, real Pi integration, attached-client focus and paired performance benchmarks require separate evidence.
