# Domain Model

**Status:** Initial model; names and invariants are normative starting points, details may evolve through tests.

## 1. Core concepts

### Dispatch
A request from a parent/primary agent to delegate a unit of work.

- **DispatchRequest**: intent, task description, target agent/capability, constraints, parent session reference, and correlation identity.
- **DispatchAttempt**: one attempt to start the requested work on one candidate.
- **DispatchOutcome**: either a WorkerReceipt or a consolidated DispatchFailure.
- **WorkerReceipt**: durable reference to the worker, selected agent/model, parent relationship, and handoff metadata.

### Model capacity
- **ModelCandidate**: a selectable model configuration with provider, model identifier, capabilities/limits, and routing metadata.
- **QuotaBucket**: the actual shared rate/quota identity. Several model candidates may map to one bucket.
- **CapacityClaim**: a reservation against concurrency/weighted capacity for a worker.
- **AvailabilityState**: available, cooling down, quarantined, exhausted, or otherwise ineligible, with reason and next eligible time where known.
- **RoutingPolicy**: deterministic ordering/weighting rules across ordinary, standby, and paid last-resort capacity.

### Worker lifecycle
- **Worker**: delegated execution identified independently of the runtime session ID.
- **WorkerReference**: durable runtime handle(s), including session ID and any native task/job ID required for cancellation or resumption.
- **WorkerState**: requested, starting, running, handed-off, stopping, stopped, completed, failed, or unknown. Exact states should be reduced if the runtime cannot reliably distinguish them.
- **ProgressEvidence**: observable evidence that execution has meaningfully begun, not merely that a session was created or an async request was accepted.
- **LifecycleEvent**: progress, completion, failure, stall detection, stop, resume, or user intervention.

### Project knowledge
- **KnowledgeArtifact**: a named, versioned project-context document.
- **KnowledgeUpdate**: a proposed change with source/evidence and validation status.
- **KnowledgeHealth**: current, stale, disputed, provisional, or invalid.

### Session experience
- **TimelineEntry**: read-model representation of an operational event.
- **Notification**: user-facing delivery of a meaningful event.
- **UserPreference**: explicit settings for automation and experience.

## 2. Critical invariants

1. A dispatch request must have one correlation identity across all candidate attempts.
2. A candidate attempt must not start until its capacity claim is acquired.
3. Every acquired claim must be released exactly once on terminal startup failure, worker completion, or confirmed stop; it must remain held while the worker consumes capacity.
4. A dispatch may retry only while no meaningful worker progress has occurred.
5. Session creation or acceptance of an asynchronous prompt is not, by itself, proof of meaningful progress.
6. Once meaningful progress is observed and a WorkerReceipt is returned, dispatch retry is over. Later failure/stall is a lifecycle concern.
7. A failed attempt must not be mistaken for a running worker. Ambiguous outcomes must be reconciled before another candidate is started to avoid duplicate execution.
8. A worker reference must retain enough runtime identity to stop and resume the same execution context.
9. Quota accounting is performed against quota buckets, not merely model names.
10. Paid last-resort capacity is considered only under explicit policy and budget constraints.
11. A parent-child relationship must be preserved for discoverability and lifecycle ownership.
12. Timeline/notification failure must not corrupt domain lifecycle state.

## 3. Model selection

Model selection is an operational suitability problem, not a universal intelligence ranking. Candidate scoring may consider:
- availability and provider quota state;
- cooldown/quarantine;
- context capacity;
- latency and observed reliability;
- output limits and required capabilities;
- concurrency and weighted capacity;
- configured tier/order and paid budget.

Reasoning quality or coding quality may be represented only when reliable, task-relevant evidence exists. The current pool's availability/latency/context/output/reliability signals are useful inputs, but they do not measure reasoning or tool-use ability.

## 4. Meaningful progress

Progress is a domain decision backed by runtime evidence. It must not be inferred from:
- child session creation alone;
- prompt submission acceptance alone;
- an empty/initial status event.

Potential evidence includes a worker beginning its actual turn, emitting a substantive assistant message, or making a meaningful tool invocation. The precise rule must be validated against OpenCode event ordering and encoded behind a ProgressEvidence policy/adapter.

If the runtime cannot distinguish "started but no progress yet" from "start request outcome unknown", treat it as ambiguous and reconcile rather than launching a duplicate worker.

## 5. Failure classification

At minimum distinguish:
- **Candidate ineligible**: skip without starting.
- **Capacity unavailable**: try another eligible candidate or return no-capacity.
- **Pre-start failure**: safe to try next candidate after confirming no worker is running.
- **Ambiguous start**: reconcile by runtime identity; do not blindly retry.
- **Post-start worker failure**: return/record worker failure; lifecycle owns recovery.
- **Stall/hang**: lifecycle watcher may stop while preserving identity/context; spawner/primary agent decides continuation.
- **User cancellation**: stop attempts and/or worker according to the command; never retry.

## 6. State ownership

The domain owns invariants and transitions. Application use cases coordinate them. Infrastructure persists state and translates runtime events. Presentation surfaces render projections. No layer should infer authoritative state from a timeline string or log message.
