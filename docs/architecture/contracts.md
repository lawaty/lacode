# Architecture contracts overview

Bounded contexts collaborate through narrow application-facing ports and use-case interfaces. A context owns the contract for the capability it provides; consumers should not reach into its private domain or infrastructure implementation.

## Main boundaries

- **Dispatch ↔ Model Capacity:** candidate selection and capacity claims.
- **Dispatch ↔ Worker Lifecycle:** durable worker handoff and post-start lifecycle ownership.
- **Worker Lifecycle → Model Capacity:** attributed worker-run outcomes and execution evidence.
- **Session Experience → feature contexts:** read models and explicit user-control use cases.
- **Remote Access → Notifications / Clipboard:** transport capabilities without taking ownership of their policies.

OpenCode SDK types and operating-system APIs stay inside feature-owned infrastructure adapters. The domain and application layers remain independent of the host runtime.

Detailed ports, DTOs, and event contracts are in the [contracts reference](../reference/contracts.md).
