# Bounded contexts

Contexts are organized around business capabilities, not OpenCode API modules. These boundaries are initial ownership decisions and should change only when implementation evidence justifies it.

## Context map

| Context | Responsibility | Owns |
|---|---|---|
| **Dispatch & Orchestration** | Accept delegation, select candidates, attempt startup, hand off | Dispatch request, attempt, retry policy, outcome, worker receipt |
| **Model Capacity** | Determine eligibility and allocate model/provider capacity | Model candidate, quota bucket, capacity claim, cooldown, routing policy |
| **Worker Lifecycle** | Observe and control work after startup/handoff | Worker state, progress evidence, stop/resume identity, lifecycle events |
| **Project Knowledge** | Maintain project context useful to agents | Knowledge artifacts, update proposals, validation, drift/health |
| **Session Experience** | Present status and accept user controls | Timeline/read models, notifications, pause/resume/abort commands, preferences |

**Runtime Integration is an infrastructure boundary**, not a business context. It implements OpenCode ports and translates host-specific behavior. This prevents SDK concepts from defining the domain model.

## Relationships

1. Dispatch asks Model Capacity for eligible candidates and acquires a claim before each attempt.
2. Dispatch asks the OpenCode adapter to create/start a worker using a candidate and receives observations.
3. Runtime Integration reports facts; it does not decide retry policy or business state transitions.
4. Worker Lifecycle owns post-handoff observation, stop, and resume coordination.
5. Session Experience reads dispatch/lifecycle state and invokes application use cases for user commands.
6. Project Knowledge is consumed and updated by agent workflows; its artifacts remain independent of runtime session IDs.

## Boundary rules

- A model identifier is not a quota identity. Model Capacity owns shared quota-bucket mapping.
- A runtime session ID is not a domain worker identity. Store it in a WorkerReference.
- Dispatch retry policy ends at the confirmed handoff boundary.
- Timeline and notifications are projections; delivery failure cannot mutate authoritative lifecycle state.
- OpenCode SDK types stay in infrastructure.
- Project knowledge formats remain runtime-agnostic.
- Contexts may start as modules in one package. They do not imply separate processes or services.

## Suggested module organization

```text
contexts/
  dispatch/
  model-capacity/
  worker-lifecycle/
  project-knowledge/
  session-experience/
infrastructure/
  opencode/
  persistence/
  providers/
  process/
```
