# Domain model

This is the initial vocabulary and invariant set. Prefer the smallest model that expresses observed behavior.

## Dispatch & Orchestration

- **DispatchRequest:** task intent, target agent, constraints, parent reference, correlation ID.
- **DispatchAttempt:** one candidate-specific startup attempt.
- **DispatchOutcome:** WorkerReceipt or consolidated DispatchFailure.
- **WorkerReceipt:** durable identity and runtime reference sufficient to discover, observe, stop, and resume the worker.

## Model Capacity

- **ModelCandidate:** model plus provider, score, capability/limit and routing metadata.
- **ProviderPoolPolicy:** provider quota scope (shared or per-model), preferred slot weight, slot/weight ceilings, and optional parallel ceiling.
- **PrimaryPoolPolicy:** deterministic Go-first capacity targets, provider-diversity rules, pool size, exclusions, and bounded exploration.
- **DiscoveredPoolModel:** connected catalogue metadata describing model capabilities, context/output limits, and published price.
- **ScoredPoolCandidate:** candidate suitability score with model/provider reliability, quota-domain capacity evidence, confidence, and exploration estimates.
- **PoolRefresh:** application workflow that combines catalogue discovery, telemetry, provider policy, and atomic slot replacement.
- **PoolSelection:** ordered primary slots with independent quota domains and explicit concurrency weights.
- **QuotaDomain:** provider quota-sharing topology used only for pool construction and aggregate capacity estimation; may be provider-wide, per-model, grouped, or unknown.
- **QuotaBucket:** concrete shared provider/account quota identity; multiple model IDs may consume one bucket. Quota-domain membership is not runtime cooldown state.
- **CapacityClaim:** reservation against weighted/concurrent capacity.
- **Availability:** eligible, cooling, exhausted, quarantined, or unavailable, with evidence and reason.
- **PaidSlotAdmission:** admission against the existing paid-slot reserve policy. This is not a promise to cap the lifetime cost of a running worker.
- **ExecutionObservation:** deduplicated terminal worker-run outcome attributed to actual model, provider, and quota bucket, with token usage and duration where available; user-intervention evidence is optional.
- **OperationalAggregate:** cumulative attempts, completions, failures, aborts, stalls, tokens, duration, optional intervention observations, and rate-limit samples for a model, provider, or bucket.
- **BucketPendingUsage:** work processed by a shared quota bucket since its previous rate-limit event, including per-model contributions.
- **OperationalTelemetry:** Model Capacity's application capability for recording and querying attributed worker-run and rate-limit observations.
- **OperationalStatistics:** durable model/provider/bucket aggregates and bounded event-deduplication identities used as evidence for adaptive allocation.

## Worker Lifecycle

- **Worker:** delegated unit of work with stable domain identity.
- **WorkerReference:** opaque runtime handles (session ID and, where required, native task/job ID).
- **WorkerState:** requested, starting, running, handed-off, stopping, stopped, completed, failed, or unknown. Use only states the host can support reliably.
- **ProgressEvidence:** runtime evidence that meaningful execution has begun.
- **ActionSignature:** normalized tool identity plus normalized arguments, used to recognize repeated actions without retaining unbounded raw payloads.
- **ActionSequence:** bounded rolling sequence of signatures for one worker/session.
- **RecurrencePattern:** a detected consecutive repetition or short periodic cycle.
- **FailureFingerprint:** normalized tuple identifying a repeated failure for a specific target, model, and cause.
- **FailureStreak:** ordered consecutive observations used by the recurrence breaker.
- **LifecycleEvent:** progress, tool action, failure, recurrence trip, stall, stop, resume, completion, or user intervention.

## Project Knowledge

- **KnowledgeArtifact:** named, versioned project-context document.
- **KnowledgeUpdate:** proposed change with source/evidence and validation status.
- **KnowledgeHealth:** current, stale, disputed, provisional, or invalid.

## Session Experience

- **Notification:** delivery of a meaningful event to the user.
- **UserPreference:** explicit automation and experience setting.

## Invariants

1. One correlation identity spans all attempts for a dispatch request.
2. A candidate attempt starts only after capacity is claimed.
3. A claim is released exactly once on confirmed startup failure, worker completion, or confirmed stop; it remains held while work consumes capacity.
4. Dispatch may retry only before meaningful progress.
5. Session creation or async prompt acceptance alone is not meaningful progress.
6. After handoff, later failure/stall/recurrence belongs to Worker Lifecycle, not dispatch retry.
7. Ambiguous start must be reconciled before another candidate is launched.
8. WorkerReference retains enough identity to stop and resume the same execution context.
9. Pool construction and capacity estimation account for QuotaDomain/QuotaBucket sharing, not model count alone.
9a. Runtime availability, benching, cooldown, strike escalation, and quarantine remain attributed to the affected slot when a LaCode slot identity is available; otherwise they are model-scoped. Shared quota membership does not automatically propagate any of these states to sibling slots or models.
10. Existing paid-slot admission policy remains; it is not a mid-run spend cap and must not be represented as one.
11. Recurrence protection applies to root, pooled, pinned, free, and paid sessions.
12. A distinct failure is not blocked merely because an earlier failure occurred.
13. A repeated identical failure for the same target/model/cause trips the failure breaker before another unchanged retry/resume.
14. Timeline/notification failures cannot corrupt authoritative worker state.

## Meaningful progress

Progress must be backed by observable runtime evidence. Session creation, prompt acceptance, empty initial status events, and zero-token/empty responses are insufficient. A substantive assistant response or meaningful tool invocation may qualify, subject to verified OpenCode event semantics.

If the system cannot distinguish "not started" from "start outcome unknown", classify it as ambiguous and reconcile—never guess and retry.

## Recurrence policies

### Action recurrence

Observe completed tool actions, deduplicated by runtime call identity. Build a bounded signature from tool name and normalized arguments (stable key ordering, bounded size, sensitive-value redaction). Detect:
- consecutive identical signatures;
- short repeated cycles, initially periods 2–3.

A recurrence trip is based on repeated behavior, not elapsed time. A detector must avoid treating legitimate polling as pathological solely because the same tool is used repeatedly: thresholds, tool-specific exemptions, output/state change, and false-positive behavior must be tested before defaults are finalized.

A step ceiling may be considered only as a separately configurable safety backstop. It is not the primary loop detector and must not be introduced as a disguised cost cap.

### Failure recurrence

Normalize observed failures into stable cause classes (for example quota/rate-limit, no-capacity, provider error, timeout, tool error, aborted, empty response, unknown). Attribute each event to the actual worker/session and actual model, including resumed sessions.

A repeated identical fingerprint for the same target/model/cause blocks another unchanged resume/retry. A different cause, model, or target is not automatically blocked. Any broader mixed-failure parent churn guard requires separate evidence and explicit policy.

## Failure categories

- **Ineligible candidate:** skip without starting.
- **Confirmed pre-start failure:** release claim, record cause, and try next candidate.
- **Ambiguous start:** reconcile runtime identity before retry.
- **Post-start provider failure:** record attributed cause; lifecycle breaker governs repeated unchanged resume.
- **Action recurrence:** stop the affected worker with an explicit reason and preserve resumable identity.
- **Silent stall/hang:** time-based lifecycle backstop may stop it independently of recurrence policy.
- **User cancellation:** stop attempts and/or worker; never continue retrying.
