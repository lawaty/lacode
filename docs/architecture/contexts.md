# Bounded contexts

Contexts are organized around business capabilities, not OpenCode API modules.

## Context map

| Context | Responsibility | Owns |
|---|---|---|
| **Dispatch & Orchestration** | Accept delegation, select candidates, attempt startup, hand off | Dispatch request, attempt, startup retry policy, outcome, worker receipt |
| **Model Capacity** | Determine eligibility and allocate model/provider capacity | Model candidate, quota bucket, capacity claim, cooldown, routing policy, paid-slot admission |
| **Worker Lifecycle** | Observe, bound, and control work after startup/handoff | Worker state, progress evidence, action recurrence, failure recurrence, stop/resume identity |
| **Project Knowledge** | Maintain project context useful to agents | Knowledge artifacts, update proposals, validation, drift/health |
| **Session Experience** | Present status and accept user controls | Timeline/read models, notifications, pause/resume/abort commands, preferences |

**Runtime Integration is an infrastructure boundary**, not a business context. It translates OpenCode events, messages, tool parts, session/task IDs, cancellation, and resume semantics into runtime-independent observations.

## Relationships

1. Dispatch asks Model Capacity for ordered eligible candidates and acquires a claim before each attempt.
2. Dispatch asks Runtime Integration to start a worker and observes startup evidence.
3. Once meaningful progress is established, Worker Lifecycle owns observation, recurrence detection, stop, and resume.
4. Runtime Integration reports facts (including actual session/model/cause); it does not decide whether a pattern is pathological.
5. Model Capacity owns quota identity and capacity claims for the full lifetime of consuming work, including pinned/root sessions where they consume governed capacity.
6. Session Experience reads authoritative state and invokes application use cases; its projections never own worker truth.
7. Project Knowledge remains independent of runtime session IDs.

## Boundary rules

- A model identifier is not a quota identity. Model Capacity owns shared quota-bucket mapping.
- A runtime session ID is not a domain worker identity. Store it in a WorkerReference.
- Dispatch retry policy ends at confirmed handoff; lifecycle recovery never silently becomes dispatch retry.
- Worker Lifecycle detects recurring behavior across pooled, pinned, root, free, and paid sessions; it is not a paid-model feature.
- Time-based hang detection and deterministic recurrence detection are separate policies with separate reasons.
- Timeline and notifications are projections; delivery failure cannot mutate authoritative state.
- OpenCode SDK types stay in infrastructure.
- Project knowledge formats remain runtime-agnostic.
- Contexts are modules in one package, not separate services.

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
