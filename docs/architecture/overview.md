# Architecture

## Architectural style

LaCode is a **modular monolith** delivered as an OpenCode plugin. Use bounded contexts, explicit application use cases, and ports-and-adapters boundaries. Do not introduce distributed services, message brokers, dependency-injection frameworks, or generic runtime abstractions without a concrete need.

## Logical structure

```text
src/
  contexts/          # capability-owned domain policies and behavior
  domain/            # genuinely shared domain primitives, kept small
  application/       # use cases coordinating contexts and ports
  contracts/         # ports, DTOs, event and persistence contracts
  infrastructure/    # OpenCode, persistence, provider, process, OS adapters
  index.ts           # composition root

tests/
  unit/
  application/
  contract/
  integration/
  e2e/
```

This is a logical guide, not a mandate to create empty folders. A small context may initially be one module. Put domain concepts near the context that owns them; use shared `domain/` only for concepts genuinely shared across contexts.

## Dependency direction

- Domain policies do not import application, infrastructure, or OpenCode SDK types.
- Application use cases depend on domain behavior and contracts (ports), not concrete adapters.
- Infrastructure implements contracts and translates runtime-specific details.
- Delivery adapters invoke use cases and translate their outcomes for tools, hooks, commands, CLI/TUI, or notifications.
- The plugin entry point composes dependencies; it contains no business policy.

Contracts define boundaries; they do not become a dumping ground for arbitrary types.

## Runtime boundary

OpenCode is the supported host runtime. The infrastructure adapter translates plugin hooks/tools, session creation and parent-child relationships, model/agent selection, permission behavior, prompt submission, event streams, cancellation, resume, and session references.

OpenCode SDK types must not leak into domain entities or application policies. Runtime-specific identifiers are stored in adapter-owned references.

Do not shadow or impersonate OpenCode's native `task` tool. Any LaCode dispatch tool must have a distinct identity and explicit agent instructions. Keep native delegation available until custom dispatch demonstrates lifecycle and permission parity.

## Dispatch and lifecycle boundary

Dispatch retries only confirmed failures before meaningful progress. After meaningful progress, return a durable worker receipt and transfer responsibility to Worker Lifecycle. Capacity remains claimed for the worker's actual lifetime.

If start outcome is ambiguous, reconcile it before another attempt. A later worker failure or stall must not cause automatic duplicate execution.

## Persistence

Use the smallest persistence mechanism that satisfies concurrency, restart, and recovery requirements. Prefer versioned serializable state. Introduce a database only when file/host persistence is demonstrably insufficient.

Separate authoritative state from derived projections:
- authoritative dispatch, capacity, and lifecycle state;
- runtime session/task references;
- timeline and notification projections;
- diagnostic logs.

Timeline data is never the source of truth for worker state.

## Composition and configuration

Parse and validate configuration at the boundary, convert it into typed settings, and inject it. Time, ID generation, persistence, and runtime clients must be replaceable in tests. Avoid hidden module-global state where it prevents deterministic behavior.
