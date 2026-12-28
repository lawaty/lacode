# Decisions

- [binding] A confirmed startup failure may advance to another model candidate; once a worker starts, LaCode must reconcile and preserve that worker instead of launching replacement work. — See `src/contexts/dispatch/application/create-dispatch-coordinator.ts` (verified 2026-12-28)
- [binding] Recurrence protection applies to root, pinned, pooled, free, and paid sessions; it is not limited to model-pool dispatch. — See `src/contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-observer.ts` (verified 2026-12-28)
- [binding] Paid last-resort admission is a rolling-window policy, not a lifetime spend cap; measured usage is charged incrementally where available. — See `src/contexts/model-capacity/domain/paid-reserve.ts` (verified 2026-12-28)
- [binding] Model slot configuration is reloaded only when active claims permit a safe replacement; existing workers keep their original slot identity. — See `src/contexts/model-capacity/application/create-model-capacity.ts` (verified 2026-12-28)
- [binding] Cartographer is the only writer of `.lacode/context/`; its injected agent has a deny-by-default edit policy with a narrow map-only grant. — See `src/index.ts` (verified 2026-12-28)
