# Domain model

This is the initial shared vocabulary and invariant set. Prefer the smallest model that expresses observed behavior. Do not add entities or states without a use case that needs them.

## Dispatch & Orchestration

- **DispatchRequest:** intent, task description, target capability/agent, constraints, parent reference, correlation ID.
- **DispatchAttempt:** one candidate-specific attempt to start a request.
- **DispatchOutcome:** either a WorkerReceipt or a consolidated DispatchFailure.
- **WorkerReceipt:** durable identity and runtime reference sufficient to discover, observe, stop, and resume the worker.

## Model Capacity

- **ModelCandidate:** addressable model plus provider, capabilities/limits, routing metadata.
- **QuotaBucket:** shared quota identity; multiple candidates may consume the same bucket.
- **CapacityClaim:** reservation against weighted/concurrent capacity.
- **Availability:** eligible, cooling, exhausted, quarantined, or otherwise unavailable, with reason and next eligible time when known.
- **RoutingPolicy:** deterministic candidate ordering across ordinary, standby, and paid last-resort capacity.

## Worker Lifecycle

- **Worker:** delegated unit of work with a stable domain identity.
- **WorkerReference:** runtime handles such as OpenCode session ID and any native task/job ID required for control/resume.
- **WorkerState:** requested, starting, running, handed-off, stopping, stopped, completed, failed, or unknown. Collapse states if the host cannot reliably distinguish them.
- **ProgressEvidence:** runtime evidence that meaningful execution has begun.
- **LifecycleEvent:** progress, completion, failure, stall, stop, resume, or user intervention.

## Project Knowledge

- **KnowledgeArtifact:** named, versioned project-context document.
- **KnowledgeUpdate:** proposed change with source/evidence and validation status.
- **KnowledgeHealth:** current, stale, disputed, provisional, or invalid.

## Session Experience

- **TimelineEntry:** read-model representation of an operational event.
- **Notification:** delivery of a meaningful event to the user.
- **UserPreference:** explicit automation and experience setting.

## Invariants

1. One correlation identity spans all attempts for a dispatch request.
2. A candidate attempt starts only after capacity is claimed.
3. Every claim is released exactly once on confirmed startup failure, worker completion, or confirmed stop; it remains held while the worker consumes capacity.
4. Dispatch may retry only before meaningful progress.
5. Session creation or async prompt acceptance alone is not meaningful progress.
6. After handoff, later failure/stall belongs to Worker Lifecycle, not dispatch retry.
7. Ambiguous start must be reconciled before another candidate is launched.
8. WorkerReference retains enough identity to stop and resume the same execution context.
9. Quota accounting is by QuotaBucket, not model ID.
10. Paid last-resort capacity requires explicit policy and remaining budget.
11. Parent-child discoverability is preserved.
12. Timeline/notification failures cannot corrupt authoritative worker state.

## Meaningful progress

Progress must be backed by observable runtime evidence. Candidate evidence may include a substantive assistant message or a meaningful tool invocation. Session creation, prompt acceptance, and empty initial status events are insufficient.

The exact evidence policy must be verified against OpenCode event ordering and encoded behind an adapter/policy boundary. If the system cannot distinguish "not started" from "start outcome unknown", classify it as ambiguous and reconcile—never guess and retry.

## Failure categories

- **Ineligible candidate:** skip without starting.
- **Capacity unavailable:** consider another eligible candidate or return no capacity.
- **Confirmed pre-start failure:** release claim, record reason, and try next candidate.
- **Ambiguous start:** reconcile runtime identity before retry.
- **Post-start failure:** record worker failure; lifecycle owns next action.
- **Stall/hang:** stop while preserving resumable identity/context; spawner/primary agent decides continuation.
- **User cancellation:** stop attempts and/or worker; never continue retrying.
