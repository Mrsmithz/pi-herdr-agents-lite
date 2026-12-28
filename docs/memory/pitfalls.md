# Lite regression notes

## A registered tool may be undiscoverable

The eight parent tools are deferred. With Pi’s `-ne`, enable `-e builtin:tool-search` explicitly before diagnosing a missing registration. Explicit exclusions still apply. A preflight denial for `grep` or `find` is a different failure: check the parent’s active tools and local binaries. [Discovery test](../../tests/discovery.test.ts) · [permission diagnostics](https://github.com/Mrsmithz/pi-herdr-agents-lite/pull/13)

## Valid workspaces can have letters

`wG:p1` was rejected as `HERDR_UNAVAILABLE` while `w7:p1` passed, despite the CLI agreeing with the environment. Herdr public IDs are not decimal counters. Keep the exact parent workspace comparison when handling new IDs. The pane’s `HERDR_BIN_PATH` can also work when the shell lacks a `herdr` PATH entry. [Incident](https://github.com/Mrsmithz/pi-herdr-agents-lite/pull/12) · [parser tests](../../tests/legacy.test.ts) · [pane tests](../../tests/herdr/pane.test.ts)

## A completed agent can leave a busy pane

A 600 ms zsh `precmd` hook reproduced a leftover pane: the original shell still owned the pane but a prompt command held the foreground. [Cleanup](../../src/legacy.ts) briefly retries outside the split queue. Recheck the original target and idle shell each time. A persistent foreground command or changed owner is a reason to leave the pane alone, not force-close it. [Before and after](https://github.com/Mrsmithz/pi-herdr-agents-lite/pull/15) · [regression](../../tests/herdr/pane.test.ts)

## A supported model can have an unpinnable effort

Pi can remap `minimal` to `low` or omit an effort field. Some adapters carry the actual effort in conversation updates under a fixed envelope. [Transport](../../src/transport.ts) checks the serialized request, including historical markers and retries. Accepting the envelope alone could silently change effort. This checks what Lite sends, not what the provider serves. [Copilot change](https://github.com/Mrsmithz/pi-herdr-agents-lite/pull/14) · [wire tests](../../tests/child.test.ts)
