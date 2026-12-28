# Testing strategy

Testing follows the architecture: pure domain policy first, application behavior with fakes, then contract and runtime integration.

## Test layers

| Layer | What it proves | Typical dependencies |
|---|---|---|
| Domain unit | Invariants, state transitions, candidate ordering, retry classification | None; pure inputs |
| Application | Use-case sequencing and outcomes | In-memory repositories, fake ports, fake clock |
| Contract | Adapters honor ports and serialization rules | Adapter test doubles, fixtures |
| Infrastructure integration | OpenCode SDK, filesystem, process, OS behavior | Controlled host/test fixtures |
| End-to-end | Critical user workflows across plugin boundaries | Minimal host harness; no real provider required for normal CI |

## Critical dispatch scenarios

- Candidate ordering and exclusion reasons.
- Shared quota bucket accounting across model IDs.
- Claim acquisition before start and exactly-once release.
- Confirmed pre-start failure advances to the next candidate.
- Session creation or async acceptance alone does not count as progress.
- Meaningful progress returns a receipt and ends dispatch retries.
- Ambiguous start is reconciled before another attempt.
- All candidates fail -> one consolidated failure.
- Cancellation prevents further attempts.
- Late/duplicate/out-of-order events do not corrupt state.

## Critical lifecycle scenarios

- Capacity remains claimed after handoff while the worker is active.
- Completion or confirmed stop releases capacity exactly once.
- Watcher stops a stalled worker without destroying resumable identity.
- Resume continues the same worker/session context.
- Worker failure after handoff does not trigger automatic dispatch retry.
- User abort/pause is respected during observation and recovery.

## Cross-cutting scenarios

- Paid last-resort routing obeys explicit enablement and budget.
- Permission behavior matches the intended subagent policy and never broadens silently.
- Timeline/notification failure does not mutate authoritative state.
- Knowledge updates are validated before application.
- Context-map drift and uncertainty are represented explicitly.
- Persistence migration handles old/unknown schema versions safely.
- Multiple concurrent sessions cannot over-claim shared capacity.

## Test design

- No real model-provider calls in ordinary unit/application CI.
- Avoid wall-clock sleeps; control time and event order.
- Use deterministic IDs and isolated temporary state.
- Assert externally observable outcomes and invariants.
- Add regression tests for every production incident.
- A green build is necessary but not sufficient: review failure modes and runtime semantics.
