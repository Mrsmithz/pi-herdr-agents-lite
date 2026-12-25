# Offline Pi engine probe

[Tested revision](https://github.com/Mrsmithz/pi-herdr-agents-lite/tree/bd170e0a873524406406ea93609e1df78b6bb3cc) · [Reproduce](../prototype/README.md) · [CI run](https://github.com/Mrsmithz/pi-herdr-agents-lite/actions/runs/51761694038)

| Platform | Status | Evidence |
|---|---|---|
| WSL2 x64 (preliminary) | 13/13 pass | [environment](wsl2/environment.json), [results](wsl2/results.json) |
| Ubuntu 24.04 x64 | 13/13 pass | [environment](linux-x64/environment.json), [results](linux-x64/results.json) |
| macOS 15 arm64 | unverified | Awaiting runner |

The artifact records sanitized requests after the final policy check, denials at that boundary, tool executions and unexpected requests. The name of each check states its expected behavior. The test fails on an unscripted send, an unexpected ambient fetch, or a mismatched observation. The Linux runner used `sudo` solely to enter a new network namespace and drop privileges before starting Node. WSL2 used an unprivileged user and network namespace.

## Findings

- A host-owned `streamFn` checked the model object and thinking on both loop paths. A synthetic read ran once, then the next request included the tool result at the same effort. A forced post-tool change stopped before a second send. A restored transcript preserved the original messages and explicit off setting (`none` on this wire format). Attempts to expand tools or change effort on resume were rejected.
- Pi's OpenAI-compatible adapter can clamp unsupported effort. Reject it before calling the adapter. The HTTP 429 case produced two identical model/effort pairs. A 401 ended the turn without another send or substitution.
- Checking only the loop is insufficient: modifying the payload after that check changed what arrived at the guarded fetch. Each of two payload faults caused **two blocked attempts** because the adapter treated a thrown transport error as retryable. No altered request reached the recording provider. Keep the guard on every attempt; distinguish policy denials from transient errors in a production design. A separate call via ambient fetch was also blocked.
- A disallowed tool did not run even when deliberately registered by the fault fixture. A missing tool, empty permissions and a fabricated parent launch call produced error results without invoking an implementation. The model can still finish after a denied tool call: a text response alone does not prove task success.

## Limits

Only one synthetic model and one real Pi adapter were tested. This proves neither provider-side identity nor support for other transports. The tool callbacks are instrumented stubs; `bash` is not a sandbox. The in-process resume fixture trusts the original checkpoint. Herdr supervision, identity and recovery across processes, interface parity, combined smoke tests and the three host benchmarks remain separate work. No provider credentials, paid requests or live endpoints were used.
