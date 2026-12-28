# Quota-burn incident: architectural findings

**Incident date:** 2026-12-24 to 2026-12-25  
**Source:** legacy forensic report `docs/architecture/incidents/quota-burn-source-report.md`  
**Status:** evidence reviewed; remediation design captured, not implemented.

## Executive summary

The investigation identified two distinct runaway execution modes:

- **Action recurrence:** a worker repeatedly ran identical or alternating tool actions while each call refreshed activity. Existing time/progress-based reaping therefore did not recognize the worker as stuck.
- **Failure recurrence:** a worker repeatedly failed due to a shared provider quota condition and was resumed on the same effective model. Missing cause attribution, unbounded resume behavior, and availability rechecks sustained the loop.

The report also showed accounting/observation gaps for pinned/root sessions and abort/cancellation paths. The nominal paid-slot allowance was an admission gate, not a lifetime spend ceiling.

## Findings adopted as design constraints

1. Generic recurrence observation must cover root, pinned, pooled, free, and paid sessions.
2. Tool actions must be deduplicated by runtime call identity; streamed part updates are not separate actions.
3. Detect consecutive identical actions and short periodic cycles using bounded, normalized signatures.
4. Failure records must preserve actual session, actual model, and normalized cause—including resumed and no-claim paths.
5. Repeated identical target/model/cause failures must stop unchanged retries/resumes. Different failures must not be blocked by this specific rule.
6. Every terminal path must reconcile worker state and capacity/accounting, even when the normal after-hook is skipped.
7. Keep time-based silent-hang detection as a separate backstop.
8. Keep `pool_recheck` removed.
9. Do not add a dollar cap. Preserve `paidReserve` unchanged and document its admission-only semantics.

## Design critique and refinements

### Action signatures

The proposed signature of tool name plus normalized arguments is a useful starting point, but it is not sufficient by itself to define a harmful loop. Some legitimate workflows poll the same command or inspect the same status repeatedly.

The detector should:
- use stable key ordering and bounded canonicalization;
- redact secrets and avoid storing raw prompts/large argument payloads;
- deduplicate by call ID and count completed actions;
- recognize repeated periods (initially 1–3);
- consider result/output fingerprint or relevant state change to reduce false positives;
- provide explicit exemptions/threshold overrides only when justified by observed legitimate workflows.

A deterministic detector is deterministic relative to its observations and policy. It cannot infer semantic usefulness from signatures alone. Therefore thresholds must be validated against real traces and adversarial/legitimate fixtures before choosing production defaults.

### Step ceilings

A global fixed step ceiling (for example, 200 child / 500 root steps) is not accepted as the primary recurrence solution. It can terminate legitimate long tasks and is not a loop detector. A generous configurable ceiling may be evaluated later as an independent safety backstop, but it must not be described as a spend cap or substitute for recurrence analysis.

### Failure fingerprints

The fingerprint must identify the same logical target and actual execution model, not merely the model selected for a new route. Resumed sessions are especially important because they may not emit a new session-created event and may continue using the original pinned model.

Cause normalization must happen at the runtime boundary while the evidence is available. An unknown cause is valid only when the adapter genuinely cannot classify the failure.

The identical-failure breaker should allow one retry where policy allows, then block the next unchanged retry after the same fingerprint recurs. A changed cause/model/target is not blocked by this exact-match rule. A broad mixed-failure parent churn guard is deferred.

### Quota and accounting

A model ID is not necessarily a separate quota. Availability and cooldown are keyed by provider/account quota identity. A successful probe on one model must not clear an account-wide quota failure without evidence that the shared quota condition has reset.

Paid-slot admission is not lifetime spend accounting. Keep the existing paid-slot reserve setting as directed; do not add dollar caps. Independently ensure worker lifecycle and terminal accounting work for pinned/root paths and cancellation/abort paths.

## Remediation order

1. Fix failure attribution for resumed and no-claim paths; persist actual model/session/cause.
2. Add failure fingerprint/circuit-breaker policy and actionable pause/resume receipts.
3. Add generic action recurrence detection to Worker Lifecycle, with call deduplication and verified abort.
4. Ensure pinned/root and pooled workers are all observed.
5. Reconcile capacity/accounting on all terminal paths.
6. Prevent stale/agent-triggered probes from clearing shared quota exhaustion.
7. Align deployed prompts/configuration so they cannot instruct infinite retry or bypass the intended permission policy.
8. Validate policy thresholds with deterministic unit and event-stream regression tests.

## Explicitly not part of this remediation design

- No dollar or per-session spend cap.
- No change to paid-slot `paidReserve`.
- No expert-specific cap; generic recurrence rules apply to all sessions.
- No reintroduction of `pool_recheck`.
- No automatic replacement worker after a recurrence abort.
- No replacement of time-based silent-hang detection; it remains a separate mechanism.
