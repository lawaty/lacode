# LaCode

LaCode is an OpenCode plugin that improves the reliability, economy, continuity, and observability of delegated agent work.

It is an OpenCode-specific reliability and control layer—not a generic autonomous coding platform. It includes model capacity and dispatch, worker lifecycle recovery, Cartographer project knowledge, autonomous YKB and feature-by-feature Review agents, permission preferences, voice input, remote desktop integration, and session experience.

## Current capabilities

- Automatic connected-provider pool discovery and telemetry-informed selection, prioritizing OpenCode Go free capacity, diversifying other providers, and retaining OpenCode free fallback; shared quota-aware allocation, weighted capacity, standby and paid last-resort slots.
- Live pool status through the read-only `lacode_pool_status` tool, `/pool` command, and native sidebar Pool slots monitor (2-second refresh, per-slot parallelism and cooldown countdown).
- Reliable dispatch and worker lifecycle controls, including recurrence detection, watchdog, same-session continuation, and `/paused`, `/lacode-pause`, and `/lacode-resume` commands.
- Cartographer project context maps and drift-aware updates through `/context-init`, `/context-update`, and `/context-review`.
- YKB autonomous primary agent and Review primary agent.
- Optional YOLO permission policy with persistent TUI toggle, preserving explicit denies and decision-making prompts.
- Voice dictation and spoken answers for pending questions/permissions, plus the `lacode-voice` daemon CLI and project vocabulary guidance.
- SSH-aware worker completion notifications and native Ctrl+V clipboard shim and opt-in, size-bounded remote image transport through a restricted forced command.

The native sidebar, live pool monitor, voice and permission shortcuts, session notification lifecycle, remote desktop integrations, and vocabulary-guided transcription are restored. Timeline is explicitly deferred; a separate htop-style CLI pool view remains optional.

## Documentation

The documentation is organized top-down: start with the product and architecture guides for a holistic understanding, then consult technical references when working on a specific capability.

- [Documentation home](docs/index.md)
- [Product overview](docs/product/overview.md)
- [Problems and requirements](docs/product/problems.md)
- [Architecture overview](docs/architecture/overview.md)
- [Bounded contexts](docs/architecture/contexts.md)
- [Capability scope and implementation status](docs/capabilities/retained-capabilities.md)
- [Technical reference: domain model](docs/reference/domain-model.md)
- [Technical reference: application workflows](docs/reference/use-cases.md)
- [Technical reference: contracts](docs/reference/contracts.md)
- [Technical reference: design decisions](docs/reference/design-decisions.md)
- [Engineering guidance](docs/engineering/development.md)

When no manual pool is configured, LaCode builds and refreshes a free-model pool automatically from connected providers. It uses observed task completion and token/rate-limit telemetry to improve operational suitability estimates; it does not send benchmark prompts or assume unobserved provider limits.

## Development direction

We work model-first and test-first: context boundaries → domain model and invariants → application use cases → contracts → infrastructure adapters → delivery surfaces. LaCode is a feature-first modular monolith: each bounded context owns its domain, application, and infrastructure adapters; there is no shared infrastructure layer. OpenCode-specific behavior stays inside the owning feature's adapter, while project knowledge remains portable.

## License

See [LICENSE](LICENSE).
