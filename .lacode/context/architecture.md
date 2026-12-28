# Architecture

- [binding] The package is a feature-first modular monolith; each bounded context owns its domain, application, and infrastructure code. — See `src/contexts/README.md` (verified 2026-12-28)
- [binding] `src/index.ts` is the composition root and contains wiring, plugin hooks, and feature assembly rather than domain policy. — See `src/index.ts` (verified 2026-12-28)
- [binding] Cross-context calls use application-facing ports; OpenCode SDK types stay inside the infrastructure of the context that integrates with OpenCode. — See `src/contexts/dispatch/application/ports.ts` (verified 2026-12-28)
- [binding] Project knowledge formats and validation are runtime-agnostic; OpenCode only supplies the cartographer execution adapter. — See `src/contexts/project-knowledge/domain/map-contract.ts` (verified 2026-12-28)
- [binding] Runtime session handles are infrastructure references; worker identity and lifecycle policy remain runtime-independent. — See `src/contexts/worker-lifecycle/domain/worker.ts` (verified 2026-12-28)
