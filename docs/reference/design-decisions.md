# Design decisions

Revisit a decision when evidence demonstrates a material problem; avoid abstraction for its own sake.

## D-001 — OpenCode-specific runtime, portable knowledge

OpenCode is the supported runtime. Project knowledge formats remain runtime-agnostic.

## D-002 — Feature-first modular monolith

One plugin/package organized by bounded context. Each feature owns its domain, application use cases and ports, and infrastructure/delivery adapters. The root entry point is a composition root only. Do not create global technical-layer directories or empty template folders.

## D-003 — Model-first, TDD development

Define context ownership, domain invariants, use cases, and contracts before implementation. Write failing behavioral tests first.

## D-004 — Retry only before meaningful progress

Dispatch advances candidates only after confirmed pre-start failure. After meaningful progress, Worker Lifecycle owns recovery. Ambiguous starts are reconciled.

## D-005 — Distinct LaCode dispatch tool

A custom dispatch tool has a unique identity and never shadows native OpenCode `task`. Native Task remains available until lifecycle/permission parity is proven.

## D-006 — Ordered capacity policy

Preserve ordinary, standby, and paid last-resort semantics through ordered policy, not a tier framework.

## D-007 — Operational suitability is not intelligence

Pool scoring measures availability, quota, limits, latency, and operational reliability—not reasoning quality.

## D-008 — Lifecycle authority is separate from experience projections

Worker state and claims are authoritative. Status and notifications are projections; historical timeline UI is deferred.

## D-009 — Preserve Cartographer outcomes, redesign internals

Retain concise maps, validation, drift awareness, and uncertainty markers.

## D-010 — Smallest adequate persistence

Start with versioned persistence that meets concurrency/restart guarantees; add a database only with evidence.

## D-011 — No blind retry of non-idempotent operations

Runtime starts, stop/resume, and persistence transitions require idempotency or reconciliation.

## D-012 — Greenfield implementation, selective reuse

Replace old internals and docs. Reuse only behavior and data formats that prove valuable.

## D-013 — Deterministic recurrence protection across all sessions

Worker Lifecycle detects repeated tool-action patterns and repeated identical failures for root, pooled, pinned, free, and paid sessions. It is not limited to pool claims or paid models.

**Rationale:** Activity-based reapers can be defeated by a worker that completes the same tool call every few seconds. Repetition must be measured as a sequence of normalized actions and failure fingerprints.

**Constraints:**
- Detect consecutive identical actions and short cycles (initially periods 2–3).
- Deduplicate streamed tool-part updates by call ID.
- Use deterministic observation counts, not elapsed time, to trip recurrence.
- Keep silent-hang timeouts as a separate backstop.
- Preserve worker identity/context after abort; never auto-spawn replacement work.
- Do not persist raw secrets or unbounded arguments in signatures.

Thresholds and exemptions remain test-driven policy, not hard-coded assumptions from one incident.

## D-014 — Failure attribution is a lifecycle prerequisite

Every failure/abort path, including resumed sessions and no-claim paths, must preserve actual worker, actual model, and normalized cause. Unknown is used only when evidence is genuinely unavailable.

## D-015 — Repeated identical failure blocks unchanged retry

Permit one retry where policy allows; if the same target/model/cause fingerprint fails again consecutively, block another unchanged retry/resume and return an actionable reason. Different causes/models/targets do not trip this specific breaker.

A broader mixed-cause parent thrash guard is deferred until evidence justifies it.

## D-016 — No dollar cap; preserve paid-slot admission policy

Do not add per-session or global dollar/cost caps. Keep the existing paid-slot `paidReserve` admission policy unchanged. It must be described accurately as an admission control, not a lifetime spend ceiling. Recurrence protection is generic execution safety, not a hidden spend cap.

## D-017 — No pool recheck capability

Do not reintroduce the old `pool_recheck` tool. Cooldown release requires fresh authoritative evidence through the internal availability policy; an agent-triggered probe must not re-arm an exhausted shared account quota.

## D-018 — Claims and accounting cover every execution path

Pinned/root execution and cancelled/aborted workers must not escape Worker Lifecycle attribution or stop reconciliation merely because they bypass ordinary pool hooks or happy-path after-hooks. Model Capacity claims apply only to LaCode-routed workers; externally pinned/root sessions are observed for recurrence and failure evidence without being silently admitted to the pool.

## D-019 — Preserve daily-use capabilities, defer timeline

YKB, YOLO permissions, Review Mode, remote SSH awareness, transcription/vocabulary, clipboard forwarding, shortcuts, and TUI/sidebar remain required product capabilities. They are redesigned as feature-owned bounded contexts and adapters, not omitted from the greenfield rewrite. Timeline is the only explicitly deferred capability in this scope.

## D-020 — Pool status is a stable read model, presentation is replaceable

Model Capacity exposes a live, read-only status snapshot/stream with per-slot state, active/max parallel sessions, cooldown expiry and remaining time, role/order, and concise unavailability reason. A native OpenCode sidebar and CLI/TUI htop-style table are candidate presentations. Both consume the same application read model; neither owns or mutates pool state. Select the first presentation after verifying supported OpenCode extension surfaces.

## D-021 — Provider-diverse pool generation with Go-first capacity

The generated primary pool is provider-diverse by default while deliberately prioritizing OpenCode Go free capacity. Selection is performed in rounds: prefer one eligible quota domain per independent provider before allocating a second slot to any provider. A quota domain is the provider-wide shared bucket unless the provider manifest explicitly declares independent per-model quota windows. Aliases that resolve to the same upstream quota domain are never counted as independent diversity.

OpenCode Go free models form the preferred head of the ordered primary pool. Their combined configured concurrency should normally provide approximately 6–10 parallel tasks, using weights 3–4 and multiple eligible Go models where available. Other providers contribute a dynamic additional capacity target, normally approximately 6–10 parallel tasks in aggregate, but only within observed/declared provider limits. Shared-bucket providers default to at most one selected model/slot and low weight (1–2); providers with independent per-model windows may contribute multiple models, still with low per-slot weights (1–2). OpenCode free models remain a fallback tail and may use weights 3–4 where their shared quota policy and runtime capacity justify it.

The builder must prefer provider diversity over raw score when the pool is oversubscribed, then use operational score to choose within each provider/quota domain. It must preserve explicit exclusions, hard-failure exclusions, cooldown/availability evidence, current working pool on incomplete scans, standby slots, and paid last-resort slots. It must fail closed rather than replace a healthy pool with an incomplete or materially degraded selection.

**Rationale:** A high-scoring but provider-concentrated pool can lose most of its capacity when one provider or shared quota bucket becomes unavailable. Slot count alone is not capacity; weights and concurrency ceilings express parallel capacity, while quota domains express correlated failure.

**Current implementation status:** The selector, provider quota manifest, connected-provider catalogue reader, telemetry-informed operational scorer, and scheduled refresh pipeline are implemented. Automatic generation is enabled when no manual pool is configured; manual plugin options and pool files take precedence. Refresh is conservative: only explicitly zero-cost catalogue models enter the ordinary pool, and incomplete/empty scans or claim-blocked replacements retain the previous pool.

**Constraints:**
- Provider manifest is the source of truth for shared-provider versus per-model quota independence; unknown providers are treated as shared until evidence says otherwise.
- First-pass selection maximizes distinct independent providers/quota domains; later passes may allocate additional eligible model-specific domains.
- Do not interpret multiple model IDs sharing one bucket as multiple independent providers.
- OpenCode Go priority is an ordering/capacity preference, not permission to exceed provider/model limits.
- Keep slot count, per-slot weight, per-slot ceiling, and aggregate parallel capacity as separate values.
- Builder output must be deterministic for identical inputs and fully covered by pure selection tests.
- No live credentials, provider responses, or account-specific model IDs are embedded in the package defaults.


## D-022 — Learn operational capacity from attributed execution evidence

Model Capacity maintains durable operational statistics independently for each model, provider, and quota bucket. The statistics describe observed workload outcomes and quota behavior; they are evidence for future pool selection, not a direct measure of model intelligence.

Record deduplicated worker-run observations with outcome (completed, failed, aborted, stalled), input/output token usage, and duration where available. The optional user-intervention field is part of the domain contract but is not yet populated by runtime instrumentation. Record rate-limit events separately. At each rate-limit event, capture the work processed since the previous event for the affected shared quota bucket, including per-model contributions, then begin a new observation window. Preserve cumulative outcome/token totals and rate-limit samples across restarts. Current measurements describe worker runs, not end-to-end parent-task quality; missing OpenCode usage data is represented as zero and is not billing-grade accounting.

OpenCode Go and OpenCode free capacity are initial high-priority hypotheses based on operational experience, not fixed 20x/10x quota multipliers. Do not encode unverified quota ratios as facts. The scorer now uses confidence-shrunk model/provider completion reliability and observed tokens/tasks before rate limits from the candidate’s declared quota domain to rank candidates. These signals affect candidate order within provider-diversity and quota constraints. A small, confidence-aware exploration bonus gives under-observed models a bounded opportunity to earn direct evidence. Provider weights and parallel ceilings remain explicit policy values until enough comparable concurrency evidence exists to calibrate them safely.

Adaptive allocation must be bounded and reversible. It must distinguish model quality from provider quota exhaustion, respect authoritative availability/cooldown and shared-bucket identity, avoid overreacting to small samples, and retain limited exploration of alternatives. No learning-based policy may override hard provider/model limits, paid-slot admission, or explicit user exclusions. Task category/complexity should be considered before comparing success rates across materially different workloads.

**Rationale:** Static provider preferences are useful starting priors, but actual throughput, exhaustion behavior, and task outcomes vary by account, model, provider, and over time. Durable evidence lets LaCode improve its pool without treating guesses as quota facts.

**Implementation boundary:** Instrumentation, durable statistics, confidence-aware reliability/capacity estimates, adaptive candidate ranking, and bounded model exploration are implemented. Dynamic weight calibration, confidence/hysteresis rules for changing provider capacity, task-class-aware comparisons, and comparative evaluation are still required before the system changes configured weights automatically.


## D-023 — Separate quota topology from slot availability and cooldown

Provider quota topology describes how a provider's limits are shared across models. It is an input to pool construction and capacity estimation only. It must not be used as a runtime availability or cooldown propagation rule.

Represent quota topology explicitly as one or more quota domains per provider:
- provider-wide shared: all covered models consume the same quota domain;
- per-model: each model has an independent quota domain;
- grouped: explicit model groups share distinct domains within one provider;
- unknown: conservatively assume a shared domain for pool-diversity and capacity planning until reliable metadata establishes otherwise.

The provider manifest/policy is authoritative for declared topology; runtime observations may inform confidence but must not silently turn correlated models into independent capacity. Aliases known to consume the same upstream bucket resolve to the same domain.

Pool construction uses quota domains to avoid oversubscribing correlated capacity, diversify providers, and estimate how much independent capacity a proposed pool represents. It may limit the number or weight of slots selected from a shared domain. It does not create separate capacity merely because multiple model IDs exist.

Runtime availability, benching, quarantine, strike escalation, and cooldown remain slot-specific when the worker carries a LaCode slot identity. Root/pinned sessions without a LaCode slot retain model-scoped diagnostic evidence, but that evidence does not automatically disable configured pool slots. These states are evidence-driven. A rate limit or cooldown observed for one model must not automatically place every model in the same provider or quota domain on cooldown. The affected slot is investigated and updated according to its actual execution model, failure attribution, and authoritative recovery evidence. Shared quota topology may be retained as diagnostic context and pool-planning evidence, but it is not a command to propagate cooldown state.

**Rationale:** Shared limits create correlated capacity risk, so pool construction must account for them. But provider-level cooldown propagation can falsely disable healthy models, especially when provider error semantics or model-specific limits are ambiguous. Planning correlation and runtime failure attribution are different responsibilities.

**Constraints:**
- Quota-domain identity is not a slot identity.
- A shared quota domain may contain many model slots, but each slot retains independent runtime availability evidence.
- Never infer that all models in a shared domain are cooling merely because one model was rate-limited.
- Never infer independent quota capacity from model count alone.
- Keep provider topology metadata and per-slot cooldown state in separate domain types, persistence fields, and policies.
- Unknown topology is treated as shared for pool allocation only; it does not imply shared cooldown.
