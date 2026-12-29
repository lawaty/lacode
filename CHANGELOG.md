# Changelog

## 4.0.0-alpha.1 — greenfield foundation

LaCode 4 is a documented greenfield rebuild. The previous implementation remains available in the
`legacy/pre-redesign-2026-12-26` tag as behavioral reference, not as the active architecture.

### Added

- Feature-first modular monolith: each bounded context owns its domain, application, ports, and infrastructure adapters.
- Worker Lifecycle with durable state, action/failure recurrence breakers, silent-hang watchdog, stop reconciliation, and same-session resume.
- Model Capacity with shared quota buckets, provider/catalog availability, weighted claims, cooldowns, standby and paid last-resort admission, measured rolling-hour spend, live pool reload, and a presentation-independent pool status read model.
- Read-only `lacode_pool_status` tool with per-slot status, active/maximum parallel sessions, cooldown countdown, and aggregate utilization.
- Dispatch & Orchestration with the `lacode_dispatch` tool, ordered startup retries, ambiguous-start reconciliation, durable receipts, and same-session resume.
- Project Knowledge with six bounded Cartographer maps, source-citation validation, provisional expiry, safe project-contained persistence, change snapshots, and a restricted single-writer subagent.
- YKB autonomous primary agent and Review primary agent, preserving unattended decision policy and user-controlled feature-by-feature review/staging.
- YOLO permission policy with persistent configuration-backed TUI toggle; explicit denies and decision-making prompts remain protected.
- Voice & Vocabulary with the existing voice engine, regression tests, Groq transcription, project vocabulary guidance, a TUI dictation/voice-answer plugin, and a dedicated daemon CLI.
- Remote Access with environment/marker discovery, restricted SSH command transport, remote desktop notifications, and explicitly opt-in bounded clipboard-image transfer integrated with OpenCode's native Ctrl+V path.
- Session Experience with the native sidebar, review-file and review-step panels, current worker status, root completion/question/permission/error notifications, actionable Linux permission popups, outcome sounds, and delegated-worker handoff notifications, and pause/resume controls. Pool slots refresh every two seconds and expose parallelism and cooldown countdowns; timeline remains deferred.
- MkDocs product, architecture, design, configuration, and incident documentation.
- Focused domain, application, infrastructure, and adapter regression tests.

### Removed

- Legacy monolithic plugin implementation, old entry points, implementation-coupled tests, and obsolete package exports from the active tree.
- Global infrastructure and presentation layers; infrastructure now lives inside its owning feature.
- Worker timeline projection and UI from the current scope.

### Still required migration work

The native sidebar, live pool monitor, voice and permission shortcuts, session notification lifecycle, remote desktop integrations, and vocabulary-guided transcription are restored. Timeline is deferred; a separate htop-style CLI pool view remains optional.
