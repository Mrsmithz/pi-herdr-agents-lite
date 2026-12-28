# Who owns an execution?

## Caller policy, host enforcement

Lite is a standalone host, not a workflow manager. The caller chooses assignments, concurrency, an exact model, thinking level and tools. The [session API](../../src/api.ts) and [Pi tools](../../src/extension.ts) share the execution path. A child uses selected Pi built-ins, not the parent’s extensions. A shell is not a sandbox. [Execution contract](https://github.com/Mrsmithz/pi-herdr-agents-lite/issues/2#issuecomment-8061233987)

## Dispatch, readiness and completion are different facts

A launch acknowledgement is not proof that the intended process is ready. [Supervision](../../src/supervisor.ts) verifies pane and process identity before handing over credentials, then authorizes the first request after preflight. A PID alone can be reused. A report alone can arrive while a writer is still alive. [Process identity](../../src/identity.ts) and the [shell lease](../../src/shell-lease.ts) provide separate evidence; detached descendants that close inherited descriptors fall outside this protection.

Interruption preserves a possible continuation; cancellation forbids it. Neither proves exit or rolls back changes. The [execution record](../../src/execution.ts) distinguishes an assignment from each attempt. Resume and [worktree removal](../../src/worktrees.ts) contend for one exclusive successor claim so an earlier removal approval cannot destroy a resumed checkout. An ambiguous claim needs investigation, not replay. [Lifecycle decision](https://github.com/Mrsmithz/pi-herdr-agents-lite/issues/3#issuecomment-8061631412)

## Delivery is not execution

Reload reconnects; it does not rerun the task. A single [history scan](../../src/api.ts) supplies active widget rows and outstanding delivery, including finished executions. Filtering finished records before replay loses results. [Pi integration](../../src/extension.ts) acknowledges at `message_end`, not when a message is queued. A crash can still redeliver: consumers deduplicate by execution ID and event sequence. [Startup regression](https://github.com/Mrsmithz/pi-herdr-agents-lite/pull/17)
