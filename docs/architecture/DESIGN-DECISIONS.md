# Architecture and Design Decision Record

This document records decisions agreed for the greenfield redesign. Each decision can be superseded by a later dated ADR with rationale and migration impact.

## Accepted decisions

### D-001 — Greenfield redesign, selective behavior reuse
**Decision:** Rebuild the implementation around a clean model and architecture. Existing source is reference material, not a constraint. Preserve only behavior that proves useful and reliable.  
**Reason:** Historical workarounds and accumulated complexity should not dictate the new design.  
**Consequence:** The legacy implementation remains available as a behavioral reference and rollback point while new docs and implementation are developed.

### D-002 — Product remains an OpenCode plugin
**Decision:** OpenCode is the supported execution host.  
**Reason:** Core value relies on OpenCode's primary-agent and sub-agent workflow.  
**Consequence:** Runtime integration is explicitly OpenCode-specific. Project knowledge artifacts remain portable and agent/runtime-agnostic where practical.

### D-003 — Individual developer as primary user
**Decision:** Optimize for an individual developer's high-usage, multi-session workflow.  
**Reason:** This is a personal productivity tool, not a team platform.  
**Consequence:** Avoid enterprise tenancy, collaboration, and administration abstractions without a demonstrated need.

### D-004 — Model-first, domain-oriented design
**Decision:** Define contexts, domain concepts/invariants, application use cases, and contracts before implementing adapters.  
**Reason:** Clear ownership reduces cross-feature coupling and makes behavior testable.  
**Consequence:** Model and contract docs evolve alongside tests; implementation follows the model rather than the reverse.

### D-005 — Context/domain/application/infrastructure structure
**Decision:** Use bounded contexts, domain, application, contracts, and infrastructure. No mandatory presentation layer.  
**Reason:** LaCode is a plugin; its CLI/TUI/tools/notifications are delivery mechanisms, not a conventional UI application.  
**Consequence:** Keep the module structure recognizable and lightweight.

### D-006 — TDD as the development loop
**Decision:** Write/adjust a failing test for the behavior before implementing it, then make it pass and refactor.  
**Reason:** Lifecycle, retries, concurrency, and recovery are high-risk behavior where regressions are costly.  
**Consequence:** Domain policies are tested without OpenCode/provider dependencies; adapters receive integration/contract tests.

### D-007 — Dispatch retries stop at meaningful progress
**Decision:** Retry candidate models only when startup failed before meaningful progress and the failure is confirmed. Once progress is established and handoff is returned, later failures belong to worker lifecycle recovery.  
**Reason:** Retrying an already-running worker can duplicate work or create conflicting edits.  
**Consequence:** Define and test progress evidence and ambiguous-start reconciliation before enabling automatic retries.

### D-008 — One dispatch request, bounded candidate attempts
**Decision:** The primary agent makes one dispatch request. LaCode handles candidate selection and bounded startup attempts, returning one worker receipt or one consolidated failure.  
**Reason:** Avoid repeated tool-call orchestration in the primary agent.  
**Consequence:** Candidate order, attempt limits, and failure aggregation are deterministic and observable.

### D-009 — Preserve worker identity and context
**Decision:** A stopped/stalled worker retains durable runtime references sufficient for inspection and same-context resume.  
**Reason:** Recovery should continue existing work, not silently replace it.  
**Consequence:** Session ID may not be sufficient; native task/job handles and parent relationship must be verified.

### D-010 — Three-level capacity policy, no mandatory bucket refactor
**Decision:** Preserve ordinary, standby, and paid last-resort routing semantics. Do not refactor into explicit bucket objects unless it improves actual policy clarity.  
**Reason:** Current ordered slots can represent the tiers; shared quota identity is a separate concern.  
**Consequence:** Model candidates and provider quota buckets are distinct domain concepts.

### D-011 — Operational pool, not intelligence leaderboard
**Decision:** Pool scoring focuses on availability, latency, context/output limits, reliability, quota, and capacity—not assumed reasoning/coding ability.  
**Reason:** Pool is intended to delegate mechanical work economically while primary agents retain stronger reasoning capacity.  
**Consequence:** Capability metadata may filter candidates; unsupported quality claims are excluded.

### D-012 — Timeline and notifications are projections
**Decision:** Timeline/notifications consume domain events or state projections and do not own lifecycle truth.  
**Reason:** A presentation failure must not change worker state.  
**Consequence:** Rebuild or replace the timeline if necessary; preserve useful notifications and remote-session awareness after validation.

### D-013 — Keep the architecture a modular monolith
**Decision:** No microservices, queues, or heavy frameworks without concrete need.  
**Reason:** Single-user plugin and operational simplicity.  
**Consequence:** Explicit modules and ports, in-process orchestration, minimal persistence.

## Provisional decisions / verification gates

### P-001 — Custom asynchronous dispatch tool
A distinct LaCode tool (working name `lacode_dispatch`) is the likely dispatch interface. It must not shadow native `task`. Confirm that OpenCode SDK session creation, parent-child display, permissions, cancellation, and resume can be preserved before replacing agent instructions.

### P-002 — Meaningful-progress signal
The exact OpenCode event/message/tool evidence that establishes progress is not yet finalized. Verify event ordering and race conditions in an executable proof of concept.

### P-003 — Worker identity
Determine whether a session ID plus parent ID is sufficient or whether native task/job IDs are required for cancellation, resumption, and UI behavior.

### P-004 — Persistence mechanism
Choose after mapping restart/reload requirements and existing state guarantees. Prefer the least complex option that meets them.

### P-005 — Cartographer implementation
The existing Cartographer behavior is considered valuable and currently usable. Preserve its six-map knowledge workflow, validation/drift guardrails, concise line budgets, and provisional/disputed markers unless tests or user experience reveal a concrete defect. Reimplement or adapt behind Project Knowledge boundaries.

### P-006 — Feature inventory
Model pool, Cartographer, YOLO permission behavior, YKB autonomous primary agent, Review Mode, notifications/remote SSH awareness, pause/resume, hang watcher, timeline, vocab/transcription, clipboard forwarding, shortcuts, and TUI are candidates for evaluation—not an automatic promise to port every implementation.

## Decision process

When a decision changes, add a new ADR with:
- status (proposed, accepted, superseded);
- context/problem;
- decision;
- alternatives considered;
- consequences/trade-offs;
- tests or evidence that validate it.
