# Contracts and Ports

**Status:** Initial contract design. Concrete TypeScript definitions follow after domain behavior is pinned down by tests.

## 1. Contract principles

- Contracts express intent and stable outcomes, not OpenCode implementation details.
- Use discriminated unions for expected success/failure outcomes.
- Include correlation IDs and idempotency where retries or asynchronous work exist.
- Preserve runtime handles without making them the domain identity.
- Version persisted/event contracts when their shape changes.
- Avoid a generic plugin framework; define only ports required by current use cases.

## 2. Initial ports

### ModelCapacityPort
- `listCandidates(request): Candidate[]`
- `claim(candidateId, dispatchId): CapacityClaimResult`
- `release(claimId, reason): void`
- `recordFailure(candidateId, classification, evidence): void`
- `snapshot(): CapacitySnapshot`

### WorkerRuntimePort
- `start(request, candidate, correlationId): StartResult`
- `observe(workerReference): AsyncIterable<RuntimeObservation>`
- `reconcile(correlationId, partialReference?): ReconciliationResult`
- `stop(workerReference, reason): StopResult`
- `resume(workerReference): ResumeResult`

StartResult should distinguish confirmed start, confirmed failure before start, and unknown/ambiguous outcome. It must not collapse all errors into a generic exception.

RuntimeObservation should carry timestamp, runtime identity, event kind, and evidence needed by the domain to classify progress and lifecycle transitions.

### WorkerRepository
- `save(worker)`
- `get(workerId)`
- `findByCorrelationId(correlationId)`
- `findByRuntimeReference(reference)`

### DispatchRepository
- `save(dispatch)`
- `get(dispatchId)`

### Clock
- `now(): Instant`

### IdGenerator
- `newDispatchId()`, `newWorkerId()`, `newCorrelationId()`

### EventPublisher
- `publish(domainEvent)`

### KnowledgeRepository
- `read(artifactId)`
- `saveValidated(artifact, expectedVersion)`

### NotificationPort
- `deliver(notification)`

## 3. Contract requirements

- All mutating operations that can be retried must be idempotent or accept an idempotency key.
- A start call must return enough information to reconcile an uncertain response.
- A WorkerReference must be serializable and retain all identifiers needed for cancellation, inspection, and resume.
- Runtime observations may arrive late, duplicated, or out of order. Consumers must be defensive.
- A claim token must identify one reservation and its owner.
- Error classification must be typed and stable enough for policy and tests.
- No secret/provider credential may appear in domain events, logs, or persisted diagnostics.

## 4. Open contract questions

These are deliberately unresolved until verified against OpenCode:
1. Which exact event proves a worker has begun meaningful execution?
2. Which runtime identifiers are required in addition to session ID to preserve native cancellation/resume behavior?
3. Can worker start and event subscription be made race-safe? If not, what reconciliation sequence closes the gap?
4. Which session permission defaults must be reproduced for child agents?
5. What is the smallest durable persistence mechanism that survives plugin reload/restart without creating an unnecessary database?
