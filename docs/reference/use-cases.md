# Application use cases

Application use cases coordinate domain policies and ports. They remain independent of OpenCode SDK classes.

## Dispatch

### Dispatch delegated work

1. Validate request and parent/runtime context.
2. Ask Model Capacity for ordered eligible candidates.
3. Acquire a claim for each candidate before starting it.
4. Ask Runtime Integration to start the worker and observe startup.
5. On confirmed pre-start failure, record the actual cause/model, release the claim, and continue.
6. On accepted background start, persist WorkerReference and return a durable receipt; its pending status does not imply meaningful progress.
7. Continue observing the session. Session creation and async prompt acceptance alone are not meaningful progress; asynchronous provider failures are attributed to the actual model and shared quota bucket. If a prompt request errors after persisted assistant text or a tool action exists, preserve that worker and do not retry the task on another model.
8. On ambiguous start outcome, reconcile before another attempt.
9. If all eligible candidates fail before handoff, return one consolidated failure. After handoff, Worker Lifecycle and the parent spawner own continuation; Dispatch does not blindly create replacement work.

Dispatch does not retry after handoff and does not decide whether worker output is correct.

### Cancel dispatch

Stop candidate iteration and prevent new attempts. If a worker has started, delegate to Worker Lifecycle stop. Cancellation is idempotent.

## Model Capacity

- Select candidates using availability, shared quota bucket, context/output limits, weighted capacity, ordered fallback, and paid-slot admission.
- Acquire/release claims idempotently.
- Attribute synchronous dispatch failures and asynchronous `session.error` events to the actual model and shared quota bucket before the next routing decision; duplicate runtime error events must not multiply cooldown strikes.
- Keep capacity ownership for the full active LaCode-routed worker lifetime, not merely until dispatch returns.
- Root and externally pinned sessions remain covered by Worker Lifecycle recurrence protection, but are not automatically admitted or counted by Model Capacity.

## Worker Lifecycle

### Observe execution

Consume correlated runtime events and maintain authoritative worker state. Deduplicate tool-part updates by runtime call identity so streaming updates do not inflate recurrence counts.

### Detect recurring actions

Normalize completed tool actions into bounded signatures. Detect consecutive repetition and short periodic cycles using deterministic counts. On trip:
- stop the affected execution through the verified abort path;
- persist an explicit recurrence reason;
- retain the runtime reference and context for deliberate continuation;
- notify the parent/user with an actionable explanation;
- do not automatically spawn a replacement.

### Break repeated failure/resume cycles

1. Record the real failure cause and actual model/session before formatting a pause receipt.
2. Normalize the failure fingerprint for the same target/model/cause.
3. Permit a bounded first retry where policy allows.
4. If the same fingerprint recurs consecutively, block another unchanged resume/retry and return a clear reason/action.
5. A different failure fingerprint is not blocked by this rule.
6. Do not let a probe or manual availability refresh silently clear a provider-wide cooldown without fresh, authoritative evidence.

### Stop and resume worker

Stop while preserving the same worker identity and resumable context. Resume the same worker only after checking the failure breaker and current provider/capacity evidence. The primary agent/spawner decides whether to alter the task/model or wait; LaCode does not blindly restart arbitrary work.

### Time-based stall backstop

Keep silent-hang/stall detection separate from deterministic recurrence detection. Time-based detection addresses lack of observable activity; recurrence detection addresses repeated activity without useful progress. Neither policy should erase the other's evidence.

### Complete worker

Record terminal outcome, release capacity exactly once, and publish experience events. Every terminal path—including cancellation and abort—must reconcile claims and accounting; do not rely solely on a happy-path after-hook.

## Project Knowledge

Initialize, propose, validate, apply, and review concise evidence-based project maps. Validate structure, budgets, references, uncertainty markers, and drift before applying updates.

## Session Experience

Build timeline projections, notify users, expose status, and invoke pause/resume/abort use cases. Delivery is at-least-once/possibly delayed; it is not authoritative state.

## Cross-cutting rules

- Typed expected outcomes, not repeated string parsing.
- Inject clock, IDs, persistence, and runtime clients.
- Correlate every operation and attribute observed facts to the actual runtime worker/model.
- Non-idempotent operations require idempotency or reconciliation.
- Never present a quota/provider failure as an unexplained generic cancellation when the cause is observable.
