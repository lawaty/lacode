# Bounded Contexts

**Status:** Initial context map; boundaries are hypotheses to validate during implementation.

## Context map

LaCode is organized around business capabilities, not around OpenCode API modules. The initial contexts are deliberately few.

| Context | Responsibility | Owns |
|---|---|---|
| **Dispatch & Orchestration** | Accept a delegation request, select candidates, attempt startup, and hand off a worker | Dispatch request, attempt policy, worker receipt, dispatch outcome |
| **Model Capacity** | Represent model/provider availability and allocate execution capacity | Model candidate, provider quota bucket, capacity claim, cooldown, routing policy |
| **Worker Lifecycle** | Observe and control delegated work after handoff | Worker state, progress evidence, stop/resume identity, lifecycle events |
| **Project Knowledge** | Maintain project-specific context maps and knowledge used by agents | Knowledge artifacts, map generation/validation metadata, drift state |
| **Session Experience** | Expose operational state and user controls | Timeline/read models, notifications, pause/resume commands, user preferences |
| **Runtime Integration** | Translate domain operations to OpenCode SDK/plugin APIs | OpenCode adapters, event/tool registration, permission translation |

## Relationships

- Dispatch asks Model Capacity for eligible candidates and claims capacity before attempting a start.
- Dispatch asks Runtime Integration to create and start a worker using a candidate.
- Runtime Integration reports startup/progress/lifecycle observations; it does not decide business retry policy.
- Worker Lifecycle owns post-handoff observation and recovery coordination. It can request capacity information but must not independently invent dispatch retries.
- Session Experience reads lifecycle and dispatch state and sends explicit user commands to application use cases.
- Project Knowledge is consumed by agents and may be updated by background work. It should not depend on OpenCode-specific session or tool identifiers.

## Boundary rules

1. A provider/model ID is not a quota identity. Capacity owns the mapping from model candidates to shared quota buckets.
2. A session ID is a runtime identity. Domain code refers to a worker through a stable WorkerId/WorkerReference and stores runtime references as adapter-provided identifiers.
3. Dispatch retry policy ends at the handoff boundary. Post-start recovery belongs to Worker Lifecycle.
4. Timeline and notifications are projections of events/state, not independent authorities for worker truth.
5. OpenCode types must not leak into domain entities or application policies.
6. Project knowledge formats should remain runtime-agnostic unless a specific runtime detail is genuinely part of the knowledge.
7. Contexts may begin as modules in one package. Separate services/processes are not implied.

## Initial module layout

```text
src/
  contexts/
    dispatch/
    model-capacity/
    worker-lifecycle/
    project-knowledge/
    session-experience/
  domain/
  application/
  infrastructure/
    opencode/
    persistence/
    providers/
    process/
  contracts/
  index.ts
```

This is a logical organization, not a mandate to create empty folders for every concept. Domain types and policies should live with their owning context where that is clearer; shared domain primitives belong in `domain/` only when they are genuinely shared.
