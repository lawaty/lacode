# Retained capabilities from the previous LaCode

This is a product-level inventory of behavior worth evaluating and preserving. It is not a promise to preserve old code, prompts, file layouts, configuration keys, or implementation details.

## Core capabilities

| Capability | Why it matters | Direction |
|---|---|---|
| Model pool | Moves mechanical delegated work away from expensive primary capacity | Preserve the operational policy; redesign boundaries and state ownership |
| Shared quota/cooldown handling | Model IDs can share provider/account limits | Preserve as a first-class Model Capacity concern |
| Weighted capacity and ordered fallback | Supports concurrent sessions and graceful degradation | Preserve semantics; keep policy simple |
| Watcher / hang recovery | Detects loops/stalls, stops workers, retains session context for continuation | Preserve lifecycle behavior; make identity and transitions explicit |
| Cartographer / context map | Avoids repeated cold exploration and records project boundaries | Preserve validated knowledge workflow and concise maps |
| YOLO permission preference | Removes repetitive approvals while respecting explicit denies and sensitive actions | Re-evaluate as an explicit, narrowly scoped user policy |
| YKB autonomous primary agent | Supports longer unattended workflows | Re-evaluate with clear authority, interruption, and permission boundaries |
| Review Mode | Structured review and approval workflow | Preserve the user-controlled review semantics; reassess implementation |
| Notifications and remote SSH awareness | Makes parallel and remote work visible | Preserve useful delivery behavior as projections/adapters |
| Pause/resume and shortcuts | Enables direct user control | Preserve where host APIs support reliable semantics |
| Timeline | Gives a compact history of work | Rebuild as a read model; never authoritative state |
| Vocabulary/transcription and clipboard forwarding | Reduces interaction friction | Retain only after independent value and platform constraints are reviewed |
| TUI/sidebar | Exposes context, timeline, review, and pool status | Keep optional and lightweight; avoid coupling domain to TUI |
| Portable project instructions | Reuses project knowledge across agent tools | Preserve portable knowledge and rendered instructions; not runtime orchestration |

## Cartographer knowledge worth preserving

The previous Cartographer is valuable because it creates a small set of navigational maps and updates them in the background. The useful principles are:

- Keep maps concise and navigation-oriented rather than copying source code.
- Capture repository shape, important entry points, architecture boundaries, data flow, and vocabulary.
- Validate updates against repository evidence and structural rules.
- Detect drift and avoid presenting stale knowledge as certain.
- Mark uncertain, provisional, or disputed knowledge rather than inventing certainty.
- Bound file size/line budgets so the map remains cheap to consume.
- Keep project knowledge independent of OpenCode-specific session/task IDs.

The new implementation may change the map schema and update workflow, but should retain these outcomes unless tests or usage show otherwise.

## Model pool knowledge worth preserving

The previous pool is not an intelligence leaderboard. Its useful signals are availability, latency, context/output constraints, and observed operational reliability. It routes mechanical work and manages capacity—not reasoning quality.

Preserve:
- shared provider quota identity;
- cooldowns/quarantine and evidence-based re-admission;
- weighted concurrency and claim lifecycle;
- ordinary capacity, standby fallback, paid last resort;
- explicit paid budget and reset-window behavior;
- explainable candidate ordering and exclusion reasons.

Do not force three separate tier objects. An ordered policy is enough.

## Watcher and recovery knowledge worth preserving

The watcher is valuable because it can detect non-progress/loop conditions, stop the child, and retain a session reference so the spawner can continue the same work. The boundary is essential:

- Dispatch handles only confirmed failures before meaningful progress.
- Worker Lifecycle handles post-start monitoring, stop, and resume.
- The primary/spawner decides whether and how to continue after a stop.
- LaCode must not blindly launch a second worker for a task that may already have made changes.

## Explicit re-evaluation list

These features are not automatically carried forward unchanged:
- Timeline reliability and storage strategy.
- YOLO scope and permission translation.
- YKB authority and question handling.
- Review Mode's staging/approval contract.
- SSH tunnel and notification security.
- Voice/transcription platform support.
- Clipboard and image transport.
- TUI/sidebar replacement of host UI.

For each, define user-visible behavior, owner context, contracts, failure modes, and tests before implementation.
