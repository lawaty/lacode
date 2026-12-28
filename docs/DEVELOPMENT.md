# Development Method

## 1. Model first

For each capability, work in this order:

1. **Context:** define ownership and boundaries.
2. **Domain:** identify entities/value objects, invariants, states, and domain policies.
3. **Application:** define use cases, inputs, outputs, and failure outcomes.
4. **Contracts:** define ports and runtime-independent DTOs/events.
5. **Infrastructure:** implement OpenCode, filesystem, provider, and OS adapters.
6. **Delivery surface:** expose tools, hooks, CLI/TUI, or notifications only where required.

Do not create abstractions or folders just to satisfy a template. A small capability may live in one context module while still respecting dependency direction.

## 2. TDD loop

For each behavior:

1. Write a failing test that expresses the desired observable behavior.
2. Run it and confirm it fails for the expected reason.
3. Implement the smallest change that makes it pass.
4. Run focused tests, then the full relevant suite.
5. Refactor without changing behavior.
6. Add/adjust contract and integration tests when crossing a runtime boundary.

Tests should describe behavior, not mirror private implementation details.

## 3. Test layers

- **Domain unit tests:** pure policies, transitions, invariants, scoring, retry classification.
- **Application tests:** use cases with in-memory repositories, fake clocks, fake runtime ports, and controlled event streams.
- **Contract tests:** adapters conform to ports; serialized contracts remain compatible.
- **Infrastructure integration tests:** OpenCode SDK interactions and filesystem/process behavior using controlled fixtures or test doubles.
- **End-to-end tests:** a small number of high-value plugin workflows; real providers are not required for ordinary CI.

## 4. High-risk test scenarios

Dispatch:
- candidate ordering and exclusion;
- shared quota bucket accounting;
- capacity claim/release exactly once;
- confirmed pre-start failure advances to next candidate;
- accepted async request/session creation alone does not count as progress;
- meaningful progress returns a receipt and ends dispatch retries;
- ambiguous start reconciles before any retry;
- all candidates fail -> one consolidated failure;
- user cancellation prevents further attempts.

Lifecycle:
- worker remains capacity-claimed after dispatch handoff;
- completion/confirmed stop releases capacity once;
- stall watcher stops without destroying resumable identity;
- resume uses the same worker/session context;
- late/duplicate/out-of-order events do not corrupt state.

Other:
- timeline/notification delivery failure does not mutate authoritative state;
- knowledge updates are validated before application;
- permission behavior is no broader than the intended sub-agent policy;
- paid last-resort routing respects budget and explicit enablement.

## 5. Engineering rules

- Inject clock, IDs, persistence, and runtime clients.
- Avoid sleeps in unit tests; use fake clocks and deterministic event streams.
- Prefer typed expected failures to string matching.
- Log correlation IDs and decision reasons, never credentials.
- Keep public contracts small and version persisted data.
- Do not retry non-idempotent operations without idempotency/reconciliation.
- Do not merge untested lifecycle changes. A green build is necessary but not sufficient; review behavior and failure modes.
