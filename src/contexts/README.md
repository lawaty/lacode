# Bounded-context implementation map

- **Dispatch & Orchestration** — request, ordered startup attempts, retry boundary, worker receipt.
- **Model Capacity** — model candidates, shared quota buckets, claims, cooldowns, paid admission.
- **Worker Lifecycle** — worker identity, progress, action/failure recurrence, stop/resume.
- **Project Knowledge** — portable knowledge artifacts, validation, drift and health; Cartographer behavior is the compatibility reference.
- **Session Experience** — user preferences, timeline/read models, notifications and controls.

OpenCode SDK types belong only under infrastructure adapters. These contexts are modules in one package, not services.
