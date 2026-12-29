# Architecture

## Architectural style

LaCode is a **feature-first modular monolith** delivered as an OpenCode plugin. Bounded contexts are the primary code organization unit. Each context owns its domain, application use cases and ports, and infrastructure/delivery adapters. Do not split the entire codebase into global technical layers.

Do not introduce distributed services, message brokers, dependency-injection frameworks, or generic runtime abstractions without a concrete need.

## Source organization

```text
src/
  index.ts                 # OpenCode plugin composition root
  tui.ts                   # native TUI plugin composition root
  contexts/
    dispatch/
      domain/
      application/
      infrastructure/
    model-capacity/
      domain/
      application/
      infrastructure/
    worker-lifecycle/
      domain/
      application/
      infrastructure/
    project-knowledge/
      domain/
      application/
      infrastructure/
    session-experience/
      domain/
      application/
      infrastructure/
    autonomous-agent/
      infrastructure/
    permission-policy/
      domain/
      application/
      infrastructure/
    review/
      infrastructure/
    remote-access/
      domain/
      application/
      infrastructure/
    voice-vocabulary/
      domain/
      application/
      infrastructure/
    clipboard/
      domain/
      application/
      infrastructure/

tests/
  contexts/
    <context>/
      domain/
      application/
      infrastructure/
```

The tree is a target shape, not a requirement to create empty folders. Add a layer when a feature has code that belongs there. Keep feature tests aligned with the owning context. `src/index.ts` composes the OpenCode server plugin and `src/tui.ts` composes the native TUI plugin. They are delivery composition roots, not additional application layers.

## Dependency direction inside a feature

- Domain policies do not import application, infrastructure, or OpenCode SDK types.
- Application use cases depend on domain behavior and ports defined by the feature.
- Infrastructure implements those ports and translates runtime-specific details.
- Delivery adapters (tools, hooks, commands, notifications) are owned by the feature whose use case they expose.
- The feature's domain and application remain runtime-independent.

## Cross-feature collaboration

A feature should not reach into another feature's private implementation. Collaborate through narrow application-facing ports or explicit use-case interfaces owned by the capability being called. Avoid a global `shared/`, `common/`, or `contracts/` directory by default. Extract a shared primitive only after at least two real consumers demonstrate the same semantics and ownership is clear.

## Runtime boundary

OpenCode is the supported host runtime. Each feature that needs host capabilities implements its own adapter under its own `infrastructure/` directory. The adapter translates plugin hooks/tools, session creation and parent-child relationships, model/agent selection, permission behavior, prompt submission, event streams, cancellation, resume, and session references.

OpenCode SDK types must not leak into domain entities or application policies. Runtime-specific identifiers are stored in adapter-owned references.

Do not shadow or impersonate OpenCode's native `task` tool. Any LaCode dispatch tool must have a distinct identity and explicit agent instructions. Keep native delegation available until custom dispatch demonstrates lifecycle and permission parity.

## Dispatch and lifecycle boundary

Dispatch retries only confirmed failures before meaningful progress. After meaningful progress, return a durable worker receipt and transfer responsibility to Worker Lifecycle. Capacity remains claimed for the worker's actual lifetime.

If start outcome is ambiguous, reconcile it before another attempt. A later worker failure or stall must not cause automatic duplicate execution.

## Persistence

Persistence adapters are owned by the feature whose state they store. Use the smallest mechanism that satisfies concurrency, restart, and recovery requirements. Prefer versioned serializable state. Introduce a database only when file/host persistence is demonstrably insufficient.

Separate authoritative state from derived projections:
- authoritative dispatch, capacity, and lifecycle state;
- runtime session/task references;
- timeline and notification projections;
- diagnostic logs.

Timeline data is never the source of truth for worker state.

## Composition and configuration

Parse and validate configuration at the boundary, convert it into typed settings, and inject it. Time, ID generation, persistence, and runtime clients must be replaceable in tests. Avoid hidden module-global state where it prevents deterministic behavior.
