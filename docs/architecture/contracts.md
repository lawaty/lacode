# Contracts

Contracts are the stable boundaries between application/domain behavior and infrastructure. They should be small, typed, versioned where persisted, and defined from use cases—not from an SDK's generated types.

## Core application contracts

Illustrative TypeScript shapes; implementation may refine names while preserving semantics.

```ts
type DispatchRequest = {
  dispatchId: string;
  parent: ParentReference;
  task: string;
  agent: string;
  constraints?: DispatchConstraints;
};

type WorkerReceipt = {
  workerId: string;
  dispatchId: string;
  reference: WorkerReference;
  agent: string;
  model: string;
  handedOffAt: string;
};

type DispatchFailure = {
  dispatchId: string;
  code: "NO_CANDIDATE" | "ALL_STARTS_FAILED" | "CANCELLED" | "START_AMBIGUOUS";
  attempts: AttemptFailure[];
  message: string;
};

type WorkerReference = {
  runtime: "opencode";
  sessionId: string;
  taskId?: string;
  parentSessionId: string;
};
```

These are semantic examples, not permission to expose OpenCode SDK objects. Runtime identifiers are opaque strings at the contract boundary.

## Ports

### RuntimeWorkerPort

Responsibilities:
- create child worker session with parent relationship;
- apply the intended agent/model and subagent permission policy;
- start work and expose a correlated event stream;
- distinguish confirmed pre-start failure, meaningful progress, and ambiguous start;
- stop and resume the same worker;
- retrieve/reconcile runtime references.

### ModelCapacityPort

Responsibilities:
- return ordered eligible candidates and exclusion reasons;
- acquire/release capacity claims idempotently;
- record provider/model outcomes and cooldowns;
- report paid budget and shared quota state.

### WorkerRepository

Responsibilities:
- persist worker identity, references, state, and version;
- atomically transition state and claim ownership where required;
- reconcile duplicate/out-of-order observations.

### KnowledgeRepository

Responsibilities:
- read/write versioned project knowledge artifacts;
- persist validated updates;
- expose health/drift metadata.

### EventPublisher / Clock / IdGenerator

- Publish domain/application events for projections without making delivery authoritative.
- Supply deterministic time and identity dependencies for tests.

## Event envelope

```ts
type AppEvent<T> = {
  eventId: string;
  correlationId: string;
  occurredAt: string;
  type: string;
  version: 1;
  payload: T;
};
```

Consumers must tolerate duplicate and out-of-order delivery. Include only information required by consumers; never place credentials or full private prompts in event metadata.

## Contract rules

- Application owns the meaning of a contract; infrastructure owns serialization to host APIs.
- Persisted contracts are versioned and have explicit migration/default behavior.
- Expected failures are discriminated outcomes, not unstructured exceptions.
- Unknown host states map to an explicit unknown/ambiguous outcome.
- Never treat tool output text as the authoritative lifecycle protocol.
