# Bounded contexts

Contexts are organized around business capabilities, not OpenCode API modules. The source tree is feature-first: each context owns the complete implementation slice for its capability.

## Context map

| Context | Responsibility | Owns |
|---|---|---|
| **Dispatch & Orchestration** | Accept delegation, select candidates, attempt startup, hand off | Dispatch request, attempt, startup retry policy, outcome, worker receipt |
| **Model Capacity** | Determine eligibility and allocate model/provider capacity | Model candidate, quota bucket, capacity claim, cooldown, routing policy, paid-slot admission |
| **Worker Lifecycle** | Observe, bound, and control work after startup/handoff | Worker state, progress evidence, action recurrence, failure recurrence, stop/resume identity |
| **Project Knowledge** | Maintain project context useful to agents | Knowledge artifacts, update proposals, validation, drift/health |
| **Session Experience** | Present status and accept user controls | Timeline/read models, notifications, pause/resume/abort commands, preferences |

## Feature-first module shape

Each context owns the layers it needs:

```text
src/
  index.ts                         # composition root; wiring only
  contexts/
    dispatch/
      domain/
      application/                 # use cases and ports
      infrastructure/              # OpenCode adapter, persistence, provider/process adapters as needed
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

tests/
  contexts/
    <context>/
      domain/
      application/
      infrastructure/
```

This is a target shape, not a mandate to create empty directories. A feature may initially contain only the layers it actually needs. Keep tests beside the feature boundary they verify. The root entry point is the only composition root; it wires feature-owned adapters and use cases but contains no business policy.

## Relationships

1. Dispatch asks Model Capacity for ordered eligible candidates and acquires a claim before each attempt.
2. Dispatch asks its runtime adapter to start a worker and observes startup evidence.
3. Once meaningful progress is established, Worker Lifecycle owns observation, recurrence detection, stop, and resume.
4. Runtime adapters report facts (including actual session/model/cause); they do not decide whether a pattern is pathological.
5. Model Capacity owns quota identity and capacity claims for LaCode-routed worker sessions. Arbitrary externally pinned root sessions are observed by Worker Lifecycle but are not automatically admitted or counted by the model pool.
6. Session Experience reads authoritative state and invokes application use cases; its projections never own worker truth.
7. Project Knowledge remains independent of runtime session IDs.

## Boundary rules

- A model identifier is not a quota identity. Model Capacity owns shared quota-bucket mapping.
- A runtime session ID is not a domain worker identity. Store it in a WorkerReference.
- Dispatch retry policy ends at confirmed handoff; lifecycle recovery never silently becomes dispatch retry.
- Worker Lifecycle detects recurring behavior across pooled, pinned, root, free, and paid sessions; it is not a paid-model feature. Root-session recurrence protection does not imply root-session pool-capacity accounting.
- Time-based hang detection and deterministic recurrence detection are separate policies with separate reasons.
- Timeline and notifications are projections; delivery failure cannot mutate authoritative state.
- OpenCode SDK types stay inside the infrastructure folder of the feature that uses them.
- Project knowledge formats remain runtime-agnostic.
- Cross-feature dependencies use narrow application-facing ports; avoid a global contracts bucket.
- Contexts are modules in one package, not separate services.
