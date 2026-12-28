# Feature modules

LaCode is organized feature-first. Each bounded context owns its domain model, application use cases, ports, and infrastructure/delivery adapters.

- **Dispatch & Orchestration** — request, ordered startup attempts, retry boundary, worker receipt.
- **Model Capacity** — model candidates, shared quota buckets, claims, cooldowns, paid admission.
- **Worker Lifecycle** — worker identity, progress, action/failure recurrence, stop/resume.
- **Project Knowledge** — portable knowledge artifacts, validation, drift and health; Cartographer behavior is the compatibility reference.
- **Session Experience** — user preferences, timeline/read models, notifications and controls.

A context may start with only the layers it needs. Add its `domain/`, `application/`, and `infrastructure/` when there is real code for them; do not create empty template folders.

OpenCode SDK types belong in the owning feature's infrastructure adapter. The root `src/index.ts` is the composition root only. There is no global infrastructure, application, domain, or contracts layer. Cross-context contracts are owned by the context that defines the capability and exposed through narrow application ports.

These contexts are modules in one package, not services.
