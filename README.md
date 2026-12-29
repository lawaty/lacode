# LaCode

LaCode is an OpenCode plugin that improves the reliability, economy, continuity, and observability of delegated agent work.

It is an OpenCode-specific reliability and control layer—not a generic autonomous coding platform. It includes model capacity and dispatch, worker lifecycle recovery, Cartographer project knowledge, autonomous YKB and feature-by-feature Review agents, permission preferences, voice input, remote desktop integration, and session experience.

## Current capabilities

- Model pool routing, shared quota cooldowns, weighted parallel capacity, standby and paid last-resort slots.
- Live pool status through the read-only `lacode_pool_status` tool, `/pool` command, and native sidebar Pool slots monitor (2-second refresh, per-slot parallelism and cooldown countdown).
- Reliable dispatch and worker lifecycle controls, including recurrence detection, watchdog, same-session continuation, and `/paused`, `/lacode-pause`, and `/lacode-resume` commands.
- Cartographer project context maps and drift-aware updates through `/context-init`, `/context-update`, and `/context-review`.
- YKB autonomous primary agent and Review primary agent.
- Optional YOLO permission policy with persistent TUI toggle, preserving explicit denies and decision-making prompts.
- Voice dictation and spoken answers for pending questions/permissions, plus the `lacode-voice` daemon CLI and project vocabulary guidance.
- SSH-aware worker completion notifications and native Ctrl+V clipboard shim and opt-in, size-bounded remote image transport through a restricted forced command.

The native sidebar, live pool monitor, voice and permission shortcuts, session notification lifecycle, remote desktop integrations, and vocabulary-guided transcription are restored. Timeline is explicitly deferred; a separate htop-style CLI pool view remains optional.

## Documentation

The product and architecture are documented with [MkDocs](https://www.mkdocs.org/):

- [Documentation home](docs/index.md)
- [Product overview](docs/product/overview.md)
- [Architecture](docs/architecture/overview.md)
- [Bounded contexts](docs/architecture/contexts.md)
- [Domain model](docs/architecture/domain-model.md)
- [Use cases](docs/architecture/use-cases.md)
- [Contracts](docs/architecture/contracts.md)
- [Development method](docs/engineering/development.md)
- [Testing strategy](docs/engineering/testing.md)
- [Configuration](docs/engineering/configuration.md)
- [Retained capabilities](docs/capabilities/retained-capabilities.md)
- [Quota-burn incident analysis](docs/architecture/incidents/quota-burn-2026-12-25.md)

## Development direction

We work model-first and test-first: context boundaries → domain model and invariants → application use cases → contracts → infrastructure adapters → delivery surfaces. LaCode is a feature-first modular monolith: each bounded context owns its domain, application, and infrastructure adapters; there is no shared infrastructure layer. OpenCode-specific behavior stays inside the owning feature's adapter, while project knowledge remains portable.

## License

See [LICENSE](LICENSE).
