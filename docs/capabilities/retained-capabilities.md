# Capability scope

LaCode is a personal OpenCode plugin. The greenfield redesign changes ownership, contracts, and implementation boundaries; it does not reduce the product to only its orchestration core. Existing daily-use capabilities remain in scope unless explicitly deferred below.

## Required capabilities

| Capability | Greenfield direction | Status |
|---|---|---|
| Model pool and shared quota handling | Model Capacity owns routing, quota buckets, weighted claims, cooldowns, and reload | Core implementation |
| Pool live status | Expose a read-only live snapshot of slots, active/maximum sessions, cooldown deadline/countdown, availability, and recent reason | Required; presentation undecided |
| Dispatch and worker lifecycle | Startup failover, handoff, recurrence guard, watchdog, stop/resume, and attribution | Core implementation |
| Cartographer | Preserve six bounded maps, validation, uncertainty markers, drift awareness, and single-writer behavior | Core implementation |
| YKB autonomous primary agent | Preserve the autonomous primary workflow with explicit authority, interruption, session ownership, and permission boundaries | Required |
| YOLO permission preference | Preserve fast permission handling while maintaining explicit deny rules and scope | Required |
| Review Mode | Preserve review workflow, user-controlled file review, and staging semantics | Required |
| Notifications | Preserve completion/failure notifications and configurable delivery | Required |
| SSH/remote awareness | Preserve remote-host detection and notification/clipboard transport with explicit trust and failure handling | Required |
| Pause/resume and shortcuts | Preserve user controls and convenient command/shortcut entry points | Required |
| Vocabulary and transcription | Preserve curated `.lacode/context/vocab.md` terms, derive bounded fallbacks from supported package manifests, and feed the result into speech transcription prompts | Implemented; regression tests restored |
| Clipboard forwarding | Preserve local and remote clipboard/image forwarding with safe transport and bounded payloads | Required |
| TUI/sidebar | Preserve useful existing sidebar and TUI workflows, redesigned around current domain read models | Required |
| Timeline | No timeline feature or timeline UI in the current delivery scope | Deferred |

## Pool observability

The model pool must expose a presentation-independent status query/stream. The read model should report, per configured slot:

- configured identity and model/provider;
- operational state (available, busy, cooling down, disabled, unavailable, or unknown);
- active and maximum parallel sessions;
- remaining capacity;
- cooldown expiry and time remaining;
- whether the slot is ordinary, standby, or paid last-resort;
- concise reason for unavailability and last authoritative observation time.

It should also report aggregate active sessions, aggregate capacity, and the current dispatchable slot count. Do not expose credentials or raw provider responses.

The first presentation can be selected after inspecting OpenCode extension surfaces. Candidate presentations are a native OpenCode sidebar section and a dedicated CLI/TUI table similar to htop. Both must consume the same read model; UI code must not reach into Model Capacity internals.

## Design constraints for retained features

- Reuse behavior and proven workflows from the legacy implementation, not its global technical-layer structure.
- Each capability belongs to a feature-first bounded context with its own domain, application, and infrastructure/delivery adapters.
- Runtime and OS integrations are ports/adapters; domain policies remain testable without OpenCode, a terminal, SSH, or a desktop.
- Keep native OpenCode behavior available unless parity and safe interception are demonstrated.
- Preserve explicit user control for permission, review, remote access, and autonomous-agent authority.
- A feature is not complete until its failure modes and behavioral tests are covered.

## Incident-derived lessons

The quota-burn investigation (Dec 25, 2026) documented two expensive but structurally different recurrence patterns:

1. A worker repeatedly completed the same or alternating shell commands. Because each call refreshed activity/progress, a time/progress-only reaper did not classify it as stuck.
2. A delegated worker repeatedly failed on a provider quota condition and was resumed with the same pinned model. Missing cause attribution and absent retry circuit-breaking turned a transient provider refusal into a long-running failure loop.

The incident also exposed operational blind spots:
- resumed sessions may not trigger a new session-created binding;
- routed model and actual resumed model can differ;
- no-claim abort paths can lose failure cause;
- cancellation may bypass happy-path after-hook accounting;
- root/pinned sessions can bypass pool-only guards;
- an agent-visible availability recheck can re-enable a shared exhausted quota;
- prompt instructions alone cannot enforce retry limits;
- a paid-slot admission allowance is not a lifetime spend cap.

These are design constraints and regression scenarios, not one-off patches.
