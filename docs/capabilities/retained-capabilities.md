# Retained capabilities from the previous LaCode

This inventory captures useful behavior and operational lessons, not a promise to preserve old code or configuration.

## Core capabilities

| Capability | Direction |
|---|---|
| Model pool and shared quota handling | Rebuilt in Model Capacity with shared quota buckets, cooldowns, weighted claims, ordered fallback, and live config reload |
| Weighted capacity and ordered fallback | Rebuilt with claim-time ceiling enforcement and idempotent claim identity |
| Watcher/hang recovery | Rebuilt in Worker Lifecycle with deterministic recurrence, silent-hang watchdog, stop confirmation, and same-session continuation |
| Cartographer/context map | Rebuilt in Project Knowledge with six bounded maps, source citation validation, provisional expiry, change tracking, and restricted single-writer agent |
| YOLO permission preference | Not carried into the new foundation; requires explicit scope and deny-boundary design |
| YKB autonomous primary agent | Not carried into the new foundation; requires authority, interruption, and permission design |
| Review Mode | Not carried into the new foundation; requires user-controlled review/staging semantics |
| Notifications and remote SSH awareness | Parent-session notifications are rebuilt in Session Experience; SSH/remote awareness remains deferred |
| Pause/resume and shortcuts | Same-session pause/resume is rebuilt for LaCode-managed workers; native Task children remain under OpenCode's native controls; shortcut/TUI delivery remains deferred |
| Timeline | Worker timeline projection is rebuilt; rich UI remains deferred |
| Vocabulary/transcription and clipboard forwarding | Deferred pending an independent value and supportability review |
| TUI/sidebar | Deferred; keep the plugin surface lightweight |

## Incident-derived lessons

The quota-burn investigation (Dec 25, 2026) documented two expensive but structurally different recurrence patterns:

1. A worker repeatedly completed the same or alternating shell commands. Because each call refreshed activity/progress, a time/progress-only reaper did not classify it as stuck.
2. A delegated worker repeatedly failed on a provider quota condition and was resumed with the same pinned model. Missing cause attribution and absent retry circuit-breaking turned a transient provider refusal into a long-running failure loop.

The incident also exposed operational blind spots:
- resumed sessions may not trigger a new session-created binding;
- routed model and actual resumed model can differ;
- no-claim abort paths can lose failure cause;
- cancellation may bypass happy-path after-hook accounting;
- root/pinned sessions are observed for recurrence and quota-failure evidence but are not automatically admitted to Model Capacity;
- an agent-visible availability recheck can re-enable a shared exhausted quota;
- prompt instructions alone cannot enforce retry limits;
- a paid-slot admission allowance is not a lifetime spend cap.

These are design constraints and regression scenarios, not one-off patches.

## Explicitly deferred

SSH/remote notification transport, YKB autonomous authority, Review Mode staging, YOLO policy, transcription, clipboard/image forwarding, shortcuts, and TUI/sidebar behavior need their own use cases, contracts, failure modes, and tests before implementation.
