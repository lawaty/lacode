# Worker Lifecycle

Owns worker identity, state transitions, progress, tool-call tracking, action recurrence, failure recurrence, stop confirmation, capacity release, and same-session resume.

Start with:
- `domain/worker.ts` — identity and legal state transitions.
- `domain/action-recurrence.ts` and `domain/failure-recurrence.ts` — deterministic loop and retry breakers.
- `domain/watchdog.ts` — independent silent-hang and overrun policy.
- `application/create-worker-lifecycle.ts` — stateful use cases and capacity coordination.
- `infrastructure/opencode/` — OpenCode session/event integration.

A confirmed stop preserves the session reference. A pending/unknown abort is reconciled against the same worker. Worker Lifecycle never auto-spawns replacement work.
