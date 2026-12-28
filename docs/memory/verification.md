# Verifying Lite changes

Use the [development commands and prerequisites](../../README.md#development-and-offline-checks). `corepack pnpm check` checks types and `corepack pnpm test` runs the top-level tests. `corepack pnpm test:herdr` is a separate suite with a private Legacy server, isolated Pi directory and disposable repositories.

| Changed behavior | Closest check |
| --- | --- |
| Input, capabilities, discovery | [Launch](../../tests/launch.test.ts), [API](../../tests/api.test.ts) and [discovery](../../tests/discovery.test.ts) |
| Models, effort, cancellation | [Child](../../tests/child.test.ts) exercises serialized requests, including retries and conflicting history. Catalog checks alone cannot establish wire behavior. |
| Ownership and cleanup | [Identity](../../tests/identity.test.ts), [shell lease](../../tests/shell-lease.test.ts), [Legacy IDs](../../tests/legacy.test.ts), then [real panes](../../tests/herdr/pane.test.ts) for timing and recovery. |
| Rendering and delivery | [Activity](../../tests/activity.test.ts), [widget](../../tests/widget.test.ts) and [SDK fixture](../../tests/herdr/extension.ts). A headless server cannot establish how the attached sidebar looks. |

For distribution or peer resolution changes, follow [CI](../../.github/workflows/macos.yml): install the tarball in a consumer and set `LITE_TEST_PACKAGE` to the installed package directory. Otherwise the [runner](../../tests/herdr/offline.sh) uses the source entry point.

Use synthetic credentials and scripted providers. A green run does not establish live provider access. Linux isolates the network. On macOS, `sandbox-exec` prevented process inspection with `/bin/ps`, so the suite does not provide OS-level network isolation. [Platform evidence](https://github.com/Mrsmithz/pi-herdr-agents-lite/actions/runs/51968519349)
