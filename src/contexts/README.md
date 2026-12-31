# Feature modules

LaCode is organized feature-first. Each bounded context owns its domain model, application use cases, ports, and infrastructure/delivery adapters.

- **Dispatch** — request, ordered startup attempts, retry boundary, worker receipt.
- **Model Capacity** — model candidates, shared quota buckets, claims, cooldowns, paid admission, operational telemetry and adaptive pool evidence, live pool status.
- **Worker Lifecycle** — worker identity, progress, action/failure recurrence, stop/resume, and authoritative worker-run outcome observation.
- **Project Knowledge** — portable knowledge artifacts, validation, drift and health; Cartographer behavior is the compatibility reference.
- **Autonomous Agent** — YKB primary-agent policy and delegation behavior.
- **Permission Policy** — YOLO preference, scoped permission decisions, and persistent mode configuration.
- **Review** — feature-by-feature review and user-controlled staging.
- **Remote Access** — SSH endpoint discovery, notification delivery, and restricted remote commands.
- **Voice & Vocabulary** — audio capture, transcription, and project vocabulary.
- **Clipboard** — local/remote image capture and native paste integration.
- **Session Experience** — notifications, current worker status, pause/resume, and TUI controls. Timeline is deferred.

A context may start with only the layers it needs. Add its `domain/`, `application/`, and `infrastructure/` when there is real code for them; do not create empty template folders.

OpenCode SDK types belong in the owning feature's infrastructure adapter. `src/index.ts` and `src/tui.ts` are delivery composition roots only. There is no global infrastructure, application, domain, or contracts layer. Cross-context contracts are owned by the context that defines the capability and exposed through narrow application ports.

These contexts are modules in one package, not services.
