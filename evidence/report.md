# Legacy Herdr supervision — interim evidence

[Tested revision and reproduction instructions](https://github.com/Mrsmithz/pi-herdr-agents-lite/tree/80fb873b6646adff51b04ca19faa143c5b8155d2/prototype) · [CI run](https://github.com/Mrsmithz/pi-herdr-agents-lite/actions/runs/51763800230)

| Environment | Scripted scenarios | Evidence |
|---|---|---|
| Ubuntu 24.04 x64 | 5/5 pass | [Environment](linux-x64/environment.json), [observations](linux-x64/results.json) |
| WSL2 x64 (preliminary) | 5/5 pass | [Environment](wsl2/environment.json), [observations](wsl2/results.json) |
| macOS ARM64 | unverified | Evidence not reviewed |

## What the Linux runs establish

- Two scripted Node children ran simultaneously in separate panes on the same Agents tab. The parent remained focused in server snapshots. Each launched once despite ignoring dispatch output. Pane process metadata, a start timestamp, an execution ID and a readiness file together identified each child.
- The fixture withheld completion while a 64 KiB report existed but its writer was still running. Two sequential fresh readers used a persisted acknowledgement to deliver once. After cooperative cancellation the PID was gone and the fixture refused resumption.
- A three-execution sequence preserved progress across interruption and a request for help. The synthetic clock admitted five notices at 60-second intervals and rejected an early and an excess notice. A superseded attempt could not resume.
- Crash recovery retained a checkpoint. Corrupt and missing checkpoints prevented continuation. Killing a synthetic owner led its child to save progress and exit. A stale birth time prevented a stop command. Closing a running pane without a report counted as failure only after confirming process disappearance.
- Herdr created an isolated checkout from committed HEAD. The caller refused removal while active, unauthorized, dirty or locked. Authorized removal of the clean checkout left both its branch and the primary checkout's uncommitted edit intact.

## What is still unverified

These checks support a headless Linux proof of concept, not release approval. The child is not a Pi session. No attached TUI, real extension reload, hard cancellation escalation, escaped subprocess handling, concurrent resume/removal races, process-ID reuse race or exactly-once crash recovery was demonstrated. Caller-side safety checks are not guarantees provided by Herdr itself. Combined Pi/API smoke tests and the paired host benchmarks are separate from this experiment.
