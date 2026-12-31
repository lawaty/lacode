# Architecture overview

LaCode is a **feature-first modular monolith** delivered as an OpenCode plugin.

Its code is organized around product capabilities rather than global technical layers. Each bounded context owns the domain behavior, application workflows, and infrastructure adapters needed to fulfil its responsibility.

## System shape

- **Dispatch** starts delegated work and handles safe startup failover.
- **Model Capacity** discovers connected provider models, ranks them using observed reliability and rate-limit throughput, builds a Go-first provider-diverse pool, manages concurrency, and retains operational learning.
- **Worker Lifecycle** observes and controls work after handoff, including stalls, recurrence, and recovery.
- **Project Knowledge** maintains concise, validated project context through Cartographer.
- **Developer workflow contexts** provide YKB, permission preferences, Review Mode, remote access, voice, clipboard, notifications, and session controls.

## Architectural principles

1. Organize around capabilities and explicit ownership.
2. Let contexts collaborate through narrow application-facing contracts.
3. Keep OpenCode and operating-system APIs inside infrastructure adapters.
4. Separate authoritative state from UI projections and diagnostics.
5. Retry only confirmed startup failures; preserve worker identity after handoff.
6. Add abstractions only when they protect a real boundary or behavior.

LaCode is not a distributed platform and does not need global domain, application, or infrastructure layers. Its entry points compose feature modules.

For the exact source layout and dependency rules, see the [engineering guidance](../engineering/development.md). Detailed contracts and decisions live in the [technical reference](../reference/).
