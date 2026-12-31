# Capability scope

LaCode is a personal OpenCode plugin. The greenfield redesign changes ownership, contracts, and implementation boundaries; it does not reduce the product to only its orchestration core. Existing daily-use capabilities remain in scope unless explicitly deferred below.

## Required capabilities

| Capability | Greenfield direction | Status |
|---|---|---|
| Model pool and shared quota handling | Model Capacity owns routing, quota topology, weighted claims, slot-scoped cooldowns, and reload | Implemented; automatic generation, standby/paid preservation, and slot-isolated failure state |
| Pool live status | Read-only slot snapshot, native sidebar, `/pool` command, and `lacode_pool_status` tool | Implemented; 2-second sidebar refresh, per-slot capacity and cooldown countdown; standalone CLI remains optional |
| Pool discovery, scoring, and generation | Discover connected provider catalogues, rank operational suitability, and generate a provider-diverse pool | Implemented: connected catalogue reader, confidence-aware telemetry scorer, Go-first provider-diverse selection, 15-minute refresh, atomic state replacement, and manual-pool precedence |
| Operational learning | Persist model/provider/quota-bucket outcomes, completion rates, input/output tokens, and tasks/tokens processed between rate limits for future adaptive allocation | Implemented: durable model/provider/bucket telemetry, confidence-aware reliability and quota-domain capacity estimates, bounded model exploration, adaptive candidate ranking, and `lacode_pool_stats`; dynamic weight calibration and task-class-aware learning remain future work |
| Dispatch and worker lifecycle | Startup failover, handoff, recurrence guard, watchdog, stop/resume, and attribution | Core implementation |
| Cartographer | Preserve six bounded maps, validation, uncertainty markers, drift awareness, and single-writer behavior | Core implementation |
| YKB autonomous primary agent | Preserve the autonomous primary workflow with explicit authority, interruption, session ownership, and permission boundaries | Core implementation |
| YOLO permission preference | Preserve fast permission handling while maintaining explicit deny rules and scope | Implemented; persistent TUI toggle and pending-request drain |
| Review Mode | Preserve review workflow, user-controlled file review, and staging semantics | Implemented; review agent, steps and file sidebar |
| Notifications | Preserve completion/failure notifications and configurable delivery | Implemented; local/SSH notifications for root completion, questions, permissions, unexpected errors, and delegated-worker handoff; actionable Linux permission popups and outcome sounds |
| SSH/remote awareness | Preserve remote-host detection and notification/clipboard transport with explicit trust and failure handling | Implemented; marker discovery, restricted forced-command transport and environment restoration |
| Pause/resume and shortcuts | Preserve user controls and convenient command/shortcut entry points | Implemented; Alt+P native Task pause, LaCode worker controls, voice and YOLO commands |
| Vocabulary and transcription | Preserve curated `.lacode/context/vocab.md` terms, derive bounded fallbacks from supported package manifests, and feed the result into speech transcription prompts | Implemented; direct and daemon capture paths use curated or manifest-derived vocabulary |
| Clipboard forwarding | Preserve local and remote clipboard/image forwarding with safe transport and bounded payloads | Implemented; native Ctrl+V shim and opt-in bounded remote PNG transfer |
| TUI/sidebar | Preserve useful existing sidebar and TUI workflows, redesigned around current domain read models | Implemented; native sections, Review files, Pool slots and voice/mode controls |
| Timeline | No timeline feature or timeline UI in the current delivery scope | Deferred |

## Pool observability

The model pool exposes a presentation-independent status query; presentation adapters may poll it. The read model should report, per configured slot:

- configured identity and model/provider;
- operational state (available, busy, cooling down, disabled, unavailable, or unknown);
- active and maximum parallel sessions;
- remaining capacity;
- cooldown expiry and time remaining;
- whether the slot is ordinary, standby, or paid last-resort;
- concise reason for unavailability.

The snapshot includes a shared observation timestamp and also reports aggregate active sessions, aggregate capacity, and the current dispatchable slot count. Do not expose credentials or raw provider responses. Operational statistics include worker-run outcomes, input/output token totals, and tasks/tokens observed between rate-limit events; the optional intervention field is not yet populated by runtime instrumentation. These are not end-to-end task-quality metrics.

The native OpenCode sidebar is the first presentation and polls the shared read model every two seconds. A separate CLI/TUI table similar to htop remains an optional future presentation. Both must consume the same read model; UI code must not reach into Model Capacity internals.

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
