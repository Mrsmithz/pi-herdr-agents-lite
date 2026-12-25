# pi-herdr-agents-lite

A caller gives an assignment to an execution host, which runs and supervises an agent on the caller’s behalf.

## Language

**Assignment**:
A task with its instructions and execution constraints. Its assignment ID stays the same across resumptions; its name is a display label, not an identifier.

**Execution**:
One attempt to carry out an assignment. Each launch or resumption has its own execution ID.

**Execution state**:
The host’s current assessment of an execution: starting, running, stopping, uncertain or finished. Only finished establishes that execution has ended.

**Execution outcome**:
How a finished execution ended: completed, blocked, interrupted, cancelled or failed. Completed means the agent returned a final report, not that the caller accepted the work.

**Execution result**:
The outcome and host evidence for one execution, together with the agent’s report when available.

**Notification**:
An actionable message from an agent that continues working. A help request instead ends the execution with a blocked outcome.

**Execution ownership**:
The verified link between a parent session, an execution and the resources the host may control on its behalf. A matching name or process ID alone is not proof of ownership.

**Launch acknowledgement**:
Confirmation that the host dispatched an execution. It does not establish that the agent has started work or completed the assignment.

**Child readiness**:
The child’s confirmation that it has initialized with the required model, thinking level and permissions before its first model request.

**Confirmed termination**:
Evidence that the specific child process belonging to an execution has stopped. A final report, stop request or closed pane alone is insufficient.

**Uncertain dispatch**:
A launch for which the host cannot establish whether the agent started. It is not a confirmed failure or permission to start another execution.

**Execution checkpoint**:
A record of progress, constraints and working state at a meaningful execution boundary. It supports recovery but does not prove termination or grant permission to resume.

**Interruption**:
A cooperative stop that preserves context for possible resumption.

**Cancellation**:
A request to end an assignment without allowing resumption. It does not discard file changes or execution history.

**Resumption**:
An explicit continuation of the latest eligible execution from a trustworthy checkpoint. It starts a new execution only after confirming termination and revalidating permissions, constraints and working state.

**Model pin**:
The exact provider and model the host may request throughout an execution.

**Thinking level**:
The reasoning effort required for an assignment. The selected model must support it without adjustment.

**Tool allowlist**:
The coding tools an agent may use for an assignment. An empty list permits no coding tools; the host controls communication with the caller separately.

**Managed worktree**:
An isolated checkout for an assignment, created from a committed revision rather than the caller’s uncommitted working state. Its worktree ID identifies the checkout independently of the executions that use it.

**Orphaned worktree**:
A managed checkout whose execution records are missing or inconsistent. Listing it does not establish authority to adopt or remove it.

**Reconciliation**:
Checking saved records against current process, workspace and result evidence to recover an execution’s state without restarting it. Unresolved uncertainty blocks conflicting operations.

**Delivery acknowledgement**:
Confirmation that the parent received a result or notification. It does not mean the caller accepted the work.

**Host capability**:
An operation or guarantee the host supports in its current environment. A compatible contract version alone does not establish that a capability is available.
