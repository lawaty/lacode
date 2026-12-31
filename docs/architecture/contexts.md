# Bounded contexts

Contexts are organized around business capabilities, not OpenCode API modules. The source tree is feature-first: each context owns the complete implementation slice for its capability. The greenfield redesign retains the established daily-use product capabilities; it does not remove them.

## Context map

| Context | Responsibility | Owns |
|---|---|---|
| **Dispatch** | Accept delegation, select candidates, attempt startup, hand off | Dispatch request, attempt, startup retry policy, outcome, worker receipt |
| **Model Capacity** | Determine eligibility and allocate model/provider capacity | Model candidate, quota topology/independent quota domains for pool construction, capacity claim, slot-specific availability/cooldown, routing policy, paid-slot admission, operational statistics, adaptive pool evidence, pool status read model |
| **Worker Lifecycle** | Observe, bound, and control work after startup/handoff | Worker state, progress evidence, action recurrence, failure recurrence, stop/resume identity |
| **Project Knowledge** | Maintain project context useful to agents | Knowledge artifacts, update proposals, validation, drift/health |
| **Autonomous Agent (YKB)** | Coordinate the user's autonomous primary workflow | Authority policy, run state, interruption, continuation, agent/session ownership |
| **Permission Policy** | Apply user permission preferences safely | YOLO preference, permission scope, deny rules, decision audit |
| **Review** | Manage user-controlled review and staging workflow | Review session, changed-file inventory, decisions, staging operations |
| **Remote Access** | Detect remote execution and transport user-facing signals | Host identity, remote capability, notification and clipboard transport |
| **Voice & Vocabulary** | Capture/transcribe speech and apply project vocabulary | Capture session, transcription, vocabulary, rewrite policy |
| **Clipboard** | Forward clipboard content safely across local/remote boundaries | Clipboard payload, image/text transfer, size/type policy |
| **Session Experience** | Present status and accept user controls | Notifications, pause/resume, status read models, shortcuts and TUI adapters |
| **Timeline** | Historical worker activity projection | Deferred; not in current delivery scope |

## Feature-first module shape

Each context owns the layers it needs:

```text
src/
  index.ts                         # OpenCode plugin composition root
  tui.ts                           # native TUI plugin composition root
  contexts/
    <capability>/
      domain/
      application/                 # use cases and ports
      infrastructure/              # runtime, persistence, OS, and delivery adapters as needed

tests/
  contexts/
    <capability>/
      domain/
      application/
      infrastructure/
```

This is a target shape, not a mandate to create empty directories. A feature may initially contain only the layers it actually needs. Keep tests beside the feature boundary they verify. The only cross-feature composition points are the two delivery roots: `src/index.ts` for the OpenCode server plugin and `src/tui.ts` for the native TUI plugin. Both wire feature-owned adapters and use cases but contain no business policy.

## Relationships

1. Dispatch asks Model Capacity for ordered eligible candidates and acquires a claim before each attempt.
2. Dispatch asks its runtime adapter to start a worker and observes startup evidence.
3. Once meaningful progress is established, Worker Lifecycle owns observation, recurrence detection, stop, and resume.
4. Runtime adapters report facts (including actual session/model/cause); they do not decide whether a pattern is pathological.
5. Model Capacity owns quota topology for pool construction, capacity claims, slot-specific availability/cooldowns, and durable operational telemetry for LaCode-routed worker sessions. Worker Lifecycle owns runtime observation and lifecycle outcomes, then reports attributed execution facts through a narrow application-facing port; Model Capacity owns aggregation by actual model, provider, and quota bucket. Arbitrary externally pinned root sessions are observed by Worker Lifecycle but are not automatically admitted or counted by the model pool.
6. Pool status is a read-only projection of authoritative Model Capacity state. Sidebar and CLI/TUI are alternative consumers, not owners of capacity state.
7. YKB may coordinate Dispatch and Worker Lifecycle through application ports; it does not bypass permission policy or native runtime safety.
8. Permission Policy is consulted at the OpenCode permission boundary; preferences cannot override hard deny rules or expand their configured scope.
9. Review owns review/staging decisions. Session Experience may expose commands and views but does not own review state.
10. Remote Access provides transport capabilities to Notifications and Clipboard; feature policies remain in their owning contexts.
11. Voice & Vocabulary produces text and vocabulary suggestions; it does not directly execute agent actions.
12. Session Experience reads authoritative state and invokes application use cases; its projections never own worker truth.
13. Project Knowledge remains independent of runtime session IDs.

## Boundary rules

- A model identifier is not a quota identity. Model Capacity owns provider quota-topology metadata and uses it for deterministic pool generation, diversity, and aggregate capacity estimation only. Runtime availability, benching, quarantine, and cooldown remain slot/model-specific; shared quota membership must never automatically cool sibling slots. Worker Lifecycle supplies attributed worker-run facts; it does not own pool-learning aggregates.
- A runtime session ID is not a domain worker identity. Store it in a WorkerReference.
- Dispatch retry policy ends at confirmed handoff; lifecycle recovery never silently becomes dispatch retry.
- Worker Lifecycle detects recurring behavior across pooled, pinned, root, free, and paid sessions; it is not a paid-model feature.
- Time-based hang detection and deterministic recurrence detection are separate policies with separate reasons.
- Timeline is explicitly deferred. Do not add timeline persistence, UI, or compatibility scaffolding to the current delivery.
- Notifications and status are projections; delivery failure cannot mutate authoritative state.
- OpenCode SDK types stay inside the infrastructure folder of the feature that uses them.
- OS, SSH, audio, clipboard, terminal, and process APIs stay in owning feature infrastructure adapters.
- Cross-feature dependencies use narrow application-facing ports; avoid a global contracts bucket.
- Contexts are modules in one package, not separate services.
