# Changelog

## 4.0.0-alpha.1 — greenfield foundation

LaCode 4 is a documented greenfield rebuild. The previous implementation remains available in the
`legacy/pre-redesign-2026-12-26` tag as behavioral reference, not as the active architecture.

### Added

- Feature-first modular monolith: each bounded context owns its domain, application, ports, and infrastructure adapters.
- Worker Lifecycle with durable state, action/failure recurrence breakers, silent-hang watchdog, stop reconciliation, and same-session resume.
- Model Capacity with shared quota buckets, provider/catalog availability, weighted claims, cooldowns, standby and paid last-resort admission, measured rolling-hour spend, and live pool reload.
- Dispatch & Orchestration with the `lacode_dispatch` tool, ordered startup retries, ambiguous-start reconciliation, durable receipts, and same-session resume.
- Project Knowledge with six bounded Cartographer maps, source-citation validation, provisional expiry, safe project-contained persistence, change snapshots, and a restricted single-writer subagent.
- Session Experience with parent completion notifications, worker timeline/status, and explicit pause/resume controls.
- MkDocs product, architecture, design, configuration, and incident documentation.
- Focused domain, application, infrastructure, and adapter regression tests.

### Removed

- Legacy monolithic plugin implementation, old entry points, CLI/TUI shims, implementation-coupled tests, and obsolete package exports from the active tree.
- Global infrastructure and presentation layers; infrastructure now lives inside its owning feature.

### Deferred

YOLO permission preferences, YKB autonomous-primary authority, Review Mode staging, SSH/remote notification transport, transcription, clipboard/image forwarding, shortcuts, and rich TUI/sidebar presentation remain intentionally deferred pending separate contracts and tests.
