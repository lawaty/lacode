# Architecture

**Status:** Accepted direction; implementation details remain subject to evidence and tests.

## 1. Architectural style

A modular monolith implemented as an OpenCode plugin. Use explicit bounded contexts and a ports-and-adapters boundary. Do not introduce distributed services, message brokers, dependency-injection frameworks, or generic plugin abstractions without a concrete requirement.

Preferred conceptual structure:

```text
src/
  contexts/          # bounded-context policies and domain behavior
  domain/             # genuinely shared domain primitives only
  application/        # use cases and orchestration
  contracts/          # public/internal port and data contracts
  infrastructure/     # OpenCode, persistence, provider, OS adapters
  index.ts            # plugin composition root

tests/
  unit/
  integration/
  contract/
  fixtures/
docs/
```

The user's familiar context/domain/infrastructure/application structure is retained. Presentation is not a required top-level layer: LaCode is a plugin. CLI/TUI, notifications, and tool descriptions are delivery adapters/read models under the relevant context or infrastructure boundary.

## 2. Dependency direction

```text
Infrastructure -> Application -> Domain
Contracts define boundaries between Application and Infrastructure.
Contexts own their domain rules; shared domain is kept minimal.
Plugin entry point composes adapters and use cases.
```

Domain and application code must not import OpenCode SDK types. SDK-specific code belongs in `infrastructure/opencode`.

## 3. Runtime boundary

OpenCode is the supported host runtime. The integration layer translates:
- plugin lifecycle hooks and custom tools;
- session creation and parent-child relationships;
- agent/model selection;
- permission behavior;
- prompt submission and runtime events;
- cancellation, resume, and session references;
- notifications and TUI-facing metadata.

Do not shadow or impersonate OpenCode's native `task` tool. If LaCode provides a custom dispatch tool, it must have a distinct name and explicit agent instructions. Native behavior should remain available during the proof-of-concept until parity is demonstrated.

## 4. Dispatch and worker lifecycle boundary

Dispatch retry is limited to confirmed failures before meaningful progress. A successful async API acceptance or child-session creation is not enough to return a successful handoff.

After meaningful progress:
- return a durable worker receipt to the primary agent;
- retain capacity claims for the worker's actual lifetime;
- let Worker Lifecycle observe, stop, and resume the worker;
- do not automatically start the same work on another model after a later stall/failure.

If startup outcome is ambiguous, reconcile before retrying to avoid duplicate workers.

## 5. Model capacity and routing

Routing is policy-driven and explainable. Preserve the useful three-level intent:
1. ordinary/primary capacity;
2. standby/secondary capacity;
3. paid last-resort capacity, only when policy and budget permit.

The implementation need not represent these as literal bucket objects. An ordered candidate policy is sufficient if it preserves the semantics.

The model pool manages operational suitability and shared provider capacity. It must account for:
- shared quota buckets across model IDs;
- availability, cooldown, and quarantine;
- context/output constraints and task requirements;
- latency and observed reliability;
- weighted concurrency/capacity;
- paid budget and reset windows.

Do not claim that these signals measure reasoning or coding quality.

## 6. Persistence and state

Use the smallest persistence mechanism that meets lifecycle and restart guarantees. Keep domain state serializable and versioned. Avoid introducing a database until file-backed or host-backed persistence is demonstrably insufficient.

Distinguish:
- authoritative domain state;
- runtime session/task references;
- derived timeline/notification projections;
- diagnostic logs.

A timeline is not a source of truth.

## 7. Failure handling and observability

Expected failures are typed outcomes. Unexpected faults are logged with correlation identity and safe diagnostic context. Logs must not contain credentials or sensitive prompt content by default.

Every dispatch should be explainable through:
- request/correlation ID;
- candidate order and eligibility reasons;
- claim acquisition/release;
- startup result and failure classification;
- progress/handoff evidence;
- worker runtime references;
- lifecycle transitions.

## 8. Composition and configuration

The plugin entry point should be a thin composition root. Configuration is parsed and validated at the boundary, converted into typed settings, and injected into use cases/adapters.

Prefer explicit dependencies over hidden module globals. Time, randomness, persistence, and runtime APIs should be replaceable in tests.
