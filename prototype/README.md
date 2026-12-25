# Disposable Pi execution probe — do not merge

Can a host-owned Pi agent loop keep a fixed model, reasoning effort and tool permissions across requests? This experiment runs real Pi 1.11.0 loops and the OpenAI-compatible chat completions adapter with a synthetic model, an in-memory HTTP recorder and scripted streaming replies. No real provider, Herdr or extensions. The only file changes during tests are disposable state and `.run` evidence.

Use Node 24.19.0 with Corepack, Git, and either Linux with network namespaces or macOS with `sandbox-exec`. From the branch root:

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm check
corepack pnpm test
```

Preparation may download packages. The test process has a fresh environment, disposable Git directory and no external network access. Linux tries an unprivileged network namespace, then noninteractive sudo for namespace creation only, dropping back to the caller before running Node. macOS uses a per-process deny-network profile. Failure to establish isolation stops the run. Read `.run/{environment,results}.json` for sanitized observations.

To request both CI jobs manually, push the selected prototype commit to `refs/heads/validate/engine` (fast-forward only). Ordinary pushes to `prototype/engine` do not run CI. This keeps workflow code off the default branch, where GitHub would otherwise require a `workflow_dispatch` workflow. Download `engine-linux-x64` and `engine-darwin-arm64` from the run. Compare evidence only for the same revision.

## Boundaries

- One synthetic catalog entry, adapter and endpoint. The transport guard inspects serialized requests before delivery, including retries. The adapter can clamp unsupported thinking, so preflight must reject it. The model object is host-owned; the probe deliberately rejects even a replacement object with similar fields.
- The test injects model, effort, endpoint, payload and tool faults. Tool implementations are instrumented stubs, not real shell or filesystem commands. It tests authorization, not OS sandboxing of an agent granted shell access. Ambient fetch is denied in this dedicated process; that alone would not contain arbitrary third-party code or other network stacks.
- Resume uses a trusted serialized transcript and saved policy, not process recovery. No claim of actual provider behavior, cross-adapter support, production checkpoint integrity, interactive UI, or end-to-end host readiness. Those require separate evidence. No engine microbenchmarks: startup and one/three-agent comparisons require the host.
