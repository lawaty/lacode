# Changelog

## 4.0.0-alpha.1 — greenfield foundation

LaCode 4 begins a documented greenfield rebuild. The previous implementation is retained in the git tag
`legacy/pre-redesign-2026-12-26` as behavioral reference, not as the active architecture.

### Added

- Domain-first modular-monolith composition root.
- Initial Worker Lifecycle domain model, action recurrence detector, and failure recurrence breaker.
- Application ports for worker persistence and runtime stop control.
- Application use cases for action observation and attributed failure recording.
- Focused domain regression tests.

### Removed

- Legacy monolithic plugin implementation, old entry points, CLI/TUI shims, and implementation-coupled tests from the active source tree.
- Old package subpath exports and multi-entry build.

### Not yet implemented

Model Capacity, Dispatch & Orchestration, Project Knowledge/Cartographer, Session Experience, durable lifecycle persistence, and the OpenCode runtime adapter remain planned capabilities. This alpha is a foundation, not a feature-complete replacement.
