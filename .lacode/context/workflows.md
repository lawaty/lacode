# Workflows

- [binding] Dispatch claims one candidate, persists an attempt, reconciles ambiguous starts, and retries only confirmed pre-handoff failures; after handoff Worker Lifecycle owns recovery. — See `src/contexts/dispatch/application/create-dispatch-coordinator.ts` (verified 2026-12-28)
- [binding] Completed tool actions are fingerprinted and checked for repeated/periodic behavior; a trip stops the same worker and preserves its runtime reference. — See `src/contexts/worker-lifecycle/application/observe-action.ts` (verified 2026-12-28)
- [binding] Provider failures are attributed to the actual model and target; repeated identical failure/resume cycles block unchanged retries. — See `src/contexts/worker-lifecycle/application/record-failure.ts` (verified 2026-12-28)
- [binding] Delegated results are delivered to an idle parent with durable notification markers; busy parents are left untouched for a later sweep. — See `src/contexts/session-experience/application/create-worker-notification-service.ts` (verified 2026-12-28)
- [binding] Root-session idle events compare project snapshots and dispatch the restricted Cartographer when source files changed; map validation runs after its session idles. — See `src/index.ts` (verified 2026-12-28)
