# Contracts

Contracts define runtime-independent boundaries from use cases, not from generated SDK types.

## Core DTOs

```ts
type FailureCause =
  | "rate_limit" | "quota" | "no_capacity" | "provider_error"
  | "timeout" | "aborted" | "tool_error" | "empty_response" | "unknown";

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

type WorkerReference = {
  runtime: "opencode";
  sessionId: string;
  taskId?: string;
  parentSessionId: string;
};

type ObservedToolAction = {
  workerId: string;
  callId: string;
  toolName: string;
  normalizedArguments: unknown;
  completed: boolean;
  resultFingerprint?: string;
};

type ObservedWorkerFailure = {
  workerId: string;
  targetId: string;
  actualModel: string;
  cause: FailureCause;
  occurredAt: string;
  runtimeReference: WorkerReference;
};
```

The shapes are semantic examples. Runtime identifiers remain opaque strings.

## Ports

### RuntimeWorkerPort

- Create child session with parent relationship and intended agent/model.
- Apply the intended subagent permission policy.
- Start work and expose correlated events/tool actions.
- Report actual model/session identity and classified failures, including resumed sessions.
- Stop and resume the same worker.
- Reconcile ambiguous runtime outcomes.

### ModelCapacityPort

- Return ordered eligible candidates and exclusion reasons.
- Acquire/release claims idempotently.
- Attribute terminal execution outcomes, token usage, duration, and user interventions to the actual model, provider, and shared quota bucket.
- Record rate-limit events separately and snapshot work processed since the previous event, including per-model contributions within a shared bucket.
- Expose durable operational aggregates for model, provider, and bucket without exposing credentials or raw provider responses.
- Report paid-slot admission state and quota/cooldown evidence.

### WorkerRepository

- Persist identity, references, state, recurrence counters/fingerprints, and version.
- Atomically transition state and claim ownership where required.
- Deduplicate event/call IDs and reconcile duplicate/out-of-order observations.
- Retain recurrence trip reason and resumable reference.

### EventPublisher / Clock / IdGenerator

Publish correlated events and supply deterministic time/identity dependencies. Event delivery is not authoritative.

## Recurrence detector contract

```ts
type RecurrenceDecision =
  | { kind: "continue"; observedCount: number }
  | { kind: "trip"; pattern: "identical" | "cycle"; period: number; repetitions: number; reason: string };

interface ActionRecurrencePolicy {
  observe(action: ObservedToolAction): RecurrenceDecision;
}

interface FailureRecurrencePolicy {
  observe(failure: ObservedWorkerFailure): {
    blocked: boolean;
    fingerprint: string;
    consecutiveCount: number;
    reason?: string;
  };
}
```

Implementations must be deterministic for the same ordered observations and configuration. Raw prompts, secrets, and unbounded tool arguments must not be persisted as fingerprints.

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

Consumers tolerate duplicate and out-of-order delivery. Persisted contracts are versioned.

## Contract rules

- Application owns contract meaning; infrastructure owns host serialization.
- Unknown host state maps to explicit unknown/ambiguous.
- Expected failures are discriminated outcomes.
- Cause attribution must survive abort, cancellation, resumed-session, and no-capacity paths.
- A terminal worker path must emit/reconcile claim release even if the normal after-hook is skipped.
- Tool output text is not the authoritative lifecycle protocol.
