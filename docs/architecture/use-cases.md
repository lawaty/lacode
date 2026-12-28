# Application use cases

Application use cases coordinate domain policies and ports. They should express user-visible outcomes and remain independent of OpenCode SDK classes.

## Dispatch

### Dispatch delegated work

**Input:** DispatchRequest.

**Flow:**
1. Validate request and parent/runtime context.
2. Ask Model Capacity for ordered eligible candidates.
3. For each candidate, acquire a capacity claim.
4. Ask Runtime Integration to start the worker.
5. Observe startup until meaningful progress, confirmed failure, or ambiguity/timeout.
6. On confirmed pre-start failure: release claim, record a strike/cooldown as policy dictates, and continue.
7. On meaningful progress: persist WorkerReference, retain claim, return WorkerReceipt.
8. On ambiguous outcome: reconcile before any further attempt.
9. If all candidates fail: return one consolidated DispatchFailure with attempted candidates and reasons.

**Not responsible for:** retrying work after handoff, deciding whether worker output is correct, or decomposing the task.

### Cancel dispatch

Stop candidate iteration and prevent new attempts. If a worker has already started, delegate to Worker Lifecycle's stop use case. Cancellation must be idempotent.

## Model Capacity

- **Select candidates:** apply availability, quota bucket, context/output constraints, task capability, ordering, weighted capacity, and paid-budget rules.
- **Acquire claim:** atomically reserve capacity for a dispatch/worker identity.
- **Release claim:** release exactly once after confirmed terminal conditions.
- **Record provider outcome:** update cooldown/quarantine and quota state from classified evidence.
- **Refresh availability:** probe only when policy says the result can change routing and probing is worth its cost.

## Worker Lifecycle

- **Observe worker:** correlate runtime events and update authoritative lifecycle state.
- **Stop stalled worker:** stop execution while preserving resumable identity and context.
- **Resume worker:** continue the same worker/session; do not create a replacement.
- **Complete worker:** record terminal outcome, release capacity, and publish experience events.
- **User pause/resume/abort:** apply explicit controls with clear state transitions.

The watcher detects and stops pathological execution; the spawner or primary agent decides whether and how to continue. LaCode must not silently restart arbitrary work.

## Project Knowledge

- **Initialize knowledge:** inspect repository and create the agreed concise map when absent.
- **Propose update:** derive a change from observed repository evidence.
- **Validate update:** check structure, budgets, references, uncertainty markers, and drift constraints.
- **Apply update:** persist only validated changes.
- **Review knowledge:** expose stale/disputed/provisional state and support deliberate correction.

The Cartographer's successful behavior is a capability to preserve, but its implementation and prompt architecture are not sacred.

## Session Experience

- **Build timeline projection:** derive a compact chronological view from authoritative events.
- **Notify user:** deliver completion, failure, question, permission, or intervention events.
- **Control worker:** expose pause/resume/abort through application use cases.
- **Inspect status:** explain active workers, model choice, capacity, and current lifecycle state.

Read models and notification adapters must tolerate duplicate, delayed, and failed delivery.

## Cross-cutting use-case rules

- Use typed expected outcomes rather than parsing arbitrary strings at every layer.
- Inject clock, IDs, persistence, and runtime ports.
- Correlate all operations with stable IDs.
- Do not retry non-idempotent runtime operations without idempotency or reconciliation.
