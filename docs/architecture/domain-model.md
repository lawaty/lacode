# Domain model overview

LaCode's domain model describes the concepts needed to understand its main capabilities. Detailed entity fields, state transitions, and invariants are maintained separately in the [domain-model reference](../reference/domain-model.md).

## Core concepts

- **Dispatch:** a delegation request, candidate startup attempts, and a durable worker receipt.
- **Model Capacity:** model candidates, quota-sharing domains, capacity claims, slot availability, pool policy, and operational statistics.
- **Worker Lifecycle:** worker identity, runtime reference, progress, failure evidence, recurrence detection, and resumable state.
- **Project Knowledge:** project maps, update proposals, validation, and drift.
- **Developer workflow:** permission preferences, review sessions, remote endpoints, voice vocabulary, and clipboard payloads.
- **Session Experience:** read-only views, notifications, and user controls over authoritative feature state.

One distinction is especially important: provider quota topology informs pool construction; it does not determine runtime cooldown propagation. A rate limit on one model does not automatically quarantine other models from the same provider.
