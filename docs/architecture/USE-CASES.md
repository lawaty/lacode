# Application Use Cases

**Status:** Initial application contract inventory.

Use cases coordinate domain policy and ports. They should be testable with in-memory fakes and should not import OpenCode SDK types.

## Dispatch & Orchestration

### DispatchWork
**Input:** DispatchRequest.

1. Validate request and parent identity.
2. Ask Model Capacity for eligible candidates in policy order.
3. Acquire a capacity claim for one candidate.
4. Ask the runtime port to create/link/start the worker.
5. Observe startup until one of: confirmed pre-start failure, ambiguous outcome, or meaningful progress.
6. On confirmed pre-start failure: record attempt, release claim, and try the next eligible candidate.
7. On ambiguous outcome: reconcile; do not start another candidate until duplication is ruled out.
8. On meaningful progress: persist WorkerReceipt and return handoff to the caller. Keep capacity claimed while worker runs.
9. If all candidates fail: return one consolidated failure with attempted candidates and classified reasons.

**Important:** DispatchWork does not retry a worker after handoff.

### ReconcileDispatch
Resolve an uncertain start using the correlation ID and runtime references. It must establish whether a worker exists and whether it has progressed before any retry is allowed.

## Model Capacity

### SelectCandidates
Return ordered candidates that satisfy request constraints and current availability/capacity/budget policy.

### ClaimCapacity
Atomically reserve capacity for a candidate and return a claim token, or a typed rejection.

### ReleaseCapacity
Release a claim idempotently. Duplicate release must not corrupt accounting.

### RecordCandidateFailure
Update reliability/cooldown/quarantine state based on a classified failure. Do not penalize candidates for failures caused by caller cancellation or unrelated runtime faults.

### RefreshCapacity
Probe or refresh provider/model state. Probes are infrastructure-driven observations; policy decides how they affect eligibility.

## Worker Lifecycle

### ObserveWorker
Consume runtime events and update worker state/progress evidence.

### StopWorker
Request a stop/abort and preserve worker references and context. A stop request is not considered complete until the runtime confirms or reconciliation establishes the result.

### ResumeWorker
Resume the same worker/session context where supported. It must not create a fresh unrelated task while presenting it as a resume.

### HandleStall
Apply the configured stall/loop policy, stop the worker safely, preserve its session reference and useful context, and notify the orchestrator/primary agent that continuation is possible.

Recovery after meaningful progress is explicit and separate from dispatch retry. The spawner or primary agent decides whether/how to continue.

## Project Knowledge

### ReadKnowledge
Load validated project knowledge artifacts for agent context.

### ProposeKnowledgeUpdate
Accept a candidate update with evidence and provenance.

### ValidateKnowledgeUpdate
Check structure, constraints, drift, and conflicting claims before applying an update.

### ApplyKnowledgeUpdate
Commit only a validated update; retain provenance and health state.

## Session Experience

### GetWorkOverview
Return active and recent workers, dispatches, status, and relevant lifecycle history.

### PauseWork / ResumeWork / CancelWork
Expose explicit user controls. Semantics must be defined per target (all work, one worker, or new dispatches) rather than overloaded.

### DeliverNotification
Translate important domain events into configured channels. Delivery failure must not roll back the event.

## Application boundaries

- Use cases depend on ports/interfaces, not SDK clients, filesystem globals, or process state.
- Use typed outcomes for expected business failures; reserve thrown exceptions for unexpected faults.
- Side effects should be explicit and observable.
- Use cases must be deterministic under a fake clock and controlled event streams where time is relevant.
