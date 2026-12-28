# Retained capabilities from the previous LaCode

This inventory captures useful behavior and operational lessons, not a promise to preserve old code or configuration.

## Core capabilities

| Capability | Direction |
|---|---|
| Model pool and shared quota handling | Preserve routing/cooldown semantics; redesign state ownership and attribution |
| Weighted capacity and ordered fallback | Preserve simple ordered policy and claim lifecycle |
| Watcher/hang recovery | Preserve stop-and-resume identity; add deterministic recurrence protection |
| Cartographer/context map | Preserve concise validated portable knowledge |
| YOLO permission preference | Re-evaluate explicit scope and deny boundaries |
| YKB autonomous primary agent | Re-evaluate authority, interruption, and permissions |
| Review Mode | Preserve user-controlled review semantics; redesign implementation |
| Notifications and remote SSH awareness | Keep as projections/adapters |
| Pause/resume and shortcuts | Preserve where host APIs support reliable semantics |
| Timeline | Rebuild as read model, never source of truth |
| Vocabulary/transcription and clipboard forwarding | Retain only where independently valuable and supportable |
| TUI/sidebar | Optional, lightweight delivery surface |

## Incident-derived lessons

The quota-burn investigation (Dec 25, 2026) documented two expensive but structurally different recurrence patterns:

1. A worker repeatedly completed the same or alternating shell commands. Because each call refreshed activity/progress, a time/progress-only reaper did not classify it as stuck.
2. A delegated worker repeatedly failed on a provider quota condition and was resumed with the same pinned model. Missing cause attribution and absent retry circuit-breaking turned a transient provider refusal into a long-running failure loop.

The incident also exposed operational blind spots:
- resumed sessions may not trigger a new session-created binding;
- routed model and actual resumed model can differ;
- no-claim abort paths can lose failure cause;
- cancellation may bypass happy-path after-hook accounting;
- pinned/root sessions can bypass pool-only guards;
- an agent-visible availability recheck can re-enable a shared exhausted quota;
- prompt instructions alone cannot enforce retry limits;
- a paid-slot admission allowance is not a lifetime spend cap.

These are design constraints and regression scenarios, not one-off patches.

## Cartographer knowledge worth preserving

- Concise navigation maps, not copied source code.
- Repository shape, entry points, architecture boundaries, data flow, and vocabulary.
- Evidence-based updates with structural validation.
- Drift detection and explicit provisional/disputed states.
- Bounded file/line budgets.
- Runtime-independent knowledge formats.

## Model pool knowledge worth preserving

- Shared provider/account quota identity.
- Cooldown/quarantine and evidence-based re-admission.
- Weighted concurrency and claim lifecycle.
- Ordinary capacity, standby fallback, paid last resort.
- Explicit paid-slot admission policy.
- Explainable candidate ordering and exclusion reasons.

Do not force three tier objects. An ordered policy is enough.

## Watcher and recovery knowledge worth preserving

- Dispatch retries only confirmed failures before meaningful progress.
- Worker Lifecycle handles post-start recurrence, stalls, stop, and resume.
- Recurrence protection applies to every execution path, not only pooled children.
- Preserve the same worker/session reference for continuation.
- The primary agent/spawner decides whether and how to continue after a stop.
- Never silently launch replacement work for a task that may already have changed files.

## Explicit re-evaluation list

Timeline reliability, permission scope, YKB authority, Review Mode staging contract, SSH/notification security, voice/transcription, clipboard/image transport, and TUI/sidebar behavior must each receive explicit use cases, contracts, failure modes, and tests before implementation.
