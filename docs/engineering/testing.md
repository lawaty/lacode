# Testing strategy

Test pure domain policies first, application sequencing with fakes second, then runtime contracts and integration. Tests are organized by feature under `tests/contexts/<context>/`, mirroring the source context rather than creating global technical-layer buckets.

## Test layers

| Layer | What it proves |
|---|---|
| Domain unit | Invariants, state transitions, routing, normalized signatures, recurrence/failure policies |
| Application | Use-case sequencing, retries, claim ownership, terminal accounting |
| Contract | Runtime adapter attribution, event deduplication, abort/resume and permission semantics |
| Infrastructure integration | OpenCode SDK, filesystem, process, and host behavior |
| End-to-end | Critical workflows across plugin boundaries |

## Dispatch regressions

- Candidate ordering and shared quota buckets.
- Claim acquired before start and released exactly once.
- Confirmed pre-start failure advances; meaningful progress ends dispatch retry.
- Session creation/async acceptance alone is not progress.
- Ambiguous start reconciles before another candidate.
- All candidates fail -> one consolidated failure.
- Cancellation prevents further attempts.

## Action recurrence regressions

- Identical completed tool action repeated beyond threshold trips.
- Period-2 alternating action cycle trips.
- Period-3 cycle trips.
- Similar tool calls with different normalized arguments do not collapse incorrectly.
- Streamed updates for one call ID count once.
- Incomplete tool calls do not count as completed actions.
- Legitimate repeated polling with changing output/state does not false-positive under the chosen policy.
- Root, pinned, pooled, free, and paid sessions are all observed.
- Trip stops the worker, records explicit cause, preserves resume reference, and does not auto-dispatch replacement work.
- Silent no-activity hang remains covered independently by time-based policy.

## Failure recurrence regressions

- First failure is recorded with actual session/model/cause.
- Resumed worker retains actual model attribution even without a new session-created event.
- No-claim abort path records cause and terminal outcome.
- Same target/model/cause repeated consecutively blocks the next unchanged retry/resume.
- Different cause, model, or target does not trip the identical-failure breaker.
- Unknown cause remains unknown only when evidence is absent.
- Probe/cooldown refresh cannot clear shared quota exhaustion without fresh authoritative evidence.
- Pause receipt communicates actionable cause and does not instruct blind infinite resume.

## Accounting and lifecycle regressions

- Capacity remains claimed after handoff while worker is active.
- Completion, abort, cancellation, and failed start release claims exactly once.
- Aborted/cancelled execution is reconciled even if normal after-hook never runs.
- Pinned/root workers are observed by generic recurrence guard.
- Paid-slot admission remains unchanged; no cost cap is introduced.
- Recurrence protection applies equally to free and paid sessions.
- Timeline/notification failures do not mutate authoritative state.

## Test design

- No real provider calls in normal unit/application tests.
- Avoid wall-clock sleeps; control event order and time.
- Use deterministic IDs and isolated state.
- Assert outcomes/invariants, not private implementation details.
- Add a regression test for every incident.
- A green build is necessary, not sufficient.
