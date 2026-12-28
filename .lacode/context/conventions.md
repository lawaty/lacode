# Conventions

- [binding] Keep modules feature-first: domain policy, application use cases/ports, and infrastructure adapters live inside the owning context. — See `src/contexts/README.md` (verified 2026-12-28)
- [binding] Keep OpenCode SDK imports inside `infrastructure/opencode/`; application and domain modules depend on runtime-neutral contracts. — See `src/contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-observer.ts` (verified 2026-12-28)
- [binding] Use explicit `.ts` import extensions; tests are Node test-runner `.mjs` files importing source modules. — See `package.json` (verified 2026-12-28)
- [binding] Inject clocks and persistence/runtime ports into application use cases so retry, expiry, and lifecycle behavior is deterministic in tests. — See `src/contexts/model-capacity/application/create-model-capacity.ts` (verified 2026-12-28)
- [binding] Do not let read models, notifications, or project maps become authoritative worker/capacity state. — See `src/contexts/session-experience/domain/timeline.ts` (verified 2026-12-28)
