# Bounded contexts

LaCode's bounded contexts represent its major product capabilities. Each context owns its behavior and state; together they form one plugin, not a collection of separate services.

| Context | Responsibility |
|---|---|
| **Dispatch** | Accept delegation, select candidates, handle confirmed startup failures, and hand off a durable worker reference. |
| **Model Capacity** | Discover connected models, build and refresh a provider-diverse pool from quota topology and operational evidence, manage capacity, and learn from worker outcomes. |
| **Worker Lifecycle** | Observe and control workers after handoff, detect stalls and recurring behavior, and preserve resumable identity. |
| **Project Knowledge** | Maintain concise, validated project knowledge through Cartographer. |
| **Autonomous Agent (YKB)** | Coordinate the autonomous primary-agent workflow. |
| **Permission Policy** | Apply YOLO preferences within explicit safety boundaries. |
| **Review** | Support user-controlled review and staging. |
| **Remote Access** | Detect remote execution and transport notifications and clipboard data. |
| **Voice & Vocabulary** | Capture and transcribe speech using project vocabulary. |
| **Clipboard** | Forward clipboard content across local and remote workflows. |
| **Session Experience** | Present status, notifications, shortcuts, and worker controls. |

Timeline/history UI is deferred and has no active bounded context or runtime feature in the current delivery scope.

Telemetry is intentionally a capability inside **Model Capacity**, not a separate bounded context. Worker Lifecycle reports attributed execution outcomes; Model Capacity owns their durable aggregation, quota-domain capacity evidence, confidence estimates, and use in future pool selection.

## How the main workflow fits together

1. Dispatch asks Model Capacity for an eligible model and capacity claim.
2. Dispatch starts the worker and handles only confirmed startup failures.
3. After handoff, Worker Lifecycle owns observation, interruption, and recovery.
4. Worker Lifecycle reports attributed execution outcomes to Model Capacity.
5. Model Capacity uses operational evidence to understand sustainable provider capacity and improve future pool construction.
6. Session Experience presents state and invokes controls without owning the underlying business state.

## Important separation

Provider quota-sharing information helps Model Capacity build a diverse pool and estimate independent capacity. Runtime cooldown and quarantine remain specific to the affected slot. Root/pinned failures without a LaCode slot are retained as model-scoped diagnostics and do not automatically disable pool slots; sharing a quota domain never propagates cooldown.

For detailed domain responsibilities, collaboration contracts, and invariants, see the [technical reference](../reference/).
