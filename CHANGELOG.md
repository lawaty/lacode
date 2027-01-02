# Changelog

All notable changes to LaCode are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versions come from git release commits; the npm version is bumped in the same
commit as the changelog entry it describes.

## [3.0.0-beta.23] — quarantine stickiness and in-opencode notices (2027-01-02)

### Changed

- Removed the voice sidecar and TUI voice commands (`lacode-voice`, `Voice: dictate/answer/check`), along with the optional wake-word (`@picovoice/porcupine-node`) and `vosk` dependencies.
- Pool availability announcements (rate-limit reset, overload cleared) now appear only as in-opencode TUI popups instead of OS desktop push notifications; session/permission/question notifications are unchanged.
- Resumable interrupted tasks (child session id or handoff captured) raise a yellow warning toast; cancellations without a resumable handle keep the red error notice/card.

### Fixed

- Probe success (background cooldown check or route preflight) now lifts only the cooling window (`liftCooling`) and retains the strike record and quarantine; a clean real task on the slot lifts quarantine instead. Repeated failures therefore escalate and reach the 4-strike quarantine instead of resetting to strike 1 after every probe.
- Transient `endpoint-unavailable` failures now escalate on repeats inside 30m (60s → 2m → 4m → 8m…, capped) and count toward quarantine like other strikes; provider-wide `provider-degraded` benches stay flat.
- Repeatedly failing slots keep a durable failure streak across explicit cooldown clears, so they still reach quarantine instead of restarting at strike 1 and getting re-routed into another 1s rate limit.

## [3.0.0-beta.22] — probe cooldown and bucket guard fixes (2027-01-02)

### Fixed

- Failed near-expiry cooldown probes for non-daily quota records now re-arm a fresh quota cooldown instead of letting the window lapse and looping on a still-limited model (beam-contributor).
- Bucket-wide strikes no longer overwrite a sibling's longer quota/daily cooldown; the directly struck model still escalates strikes while preserving a longer window, and provider-stated resets remain authoritative.

## [3.0.0-beta.21] — consolidated pool-refresh notifications (2027-01-02)

### Fixed

- Refresh notifications now send one compact summary popup per actual pool change/failure (no start popup, no huge warning dump); unchanged canary retries stay silent.
- Removed duplicate plugin TUI toasts per opencode instance (refresh status polling + pool-updated reload toasts); status line still shows refresh status.
- Real desktop notifications are suppressed when `refresh-pool.mjs` runs under the test runner without an explicit fake helper (tests no longer pop real desktop notices).
- Bind reload no longer floods "still hard-codes" warnings for models previously bound by the plugin.

### Changed

- Status/notification summary shows compact slot change, limited model count, retry timing, and warning count.

## [3.0.0-beta.20] — pool reload, notifications and loop-guard fixes (2027-01-01)

### Fixed

- Loop guard: missing/empty tool input no longer collapses into a repeated-call signature; child-session loop trips no longer abort the parent; reset clears stale tripped state; error toast delivery binds the TUI receiver correctly.
- Stale pool bindings: added actual-model attribution and drift warnings, `chat.message` hot-reload for pooled variant agents, and a pool-updated toast when bindings change.
- Reload validation now targets only changed/cooling slots, uses a cross-process probe lock/stamp to avoid duplicate probes, and caps routability with `injectedSlotCount` so undeclared slots are not routable.
- Notification delivery: surfaces daemon reachability/stderr failures instead of silently assuming delivery.

### Changed

- Cooldown classification: per-minute quota causes are treated as non-bucket/per-minute, overload uses the generic cooldown curve, and nested provider error text is preserved in full for classification.
- Score scan quota budget: skip paid-credit failures, cap account-window scans at 12, and skip daily-exhausted models.

### Added

- Refresh worker start/done/failed notifications, atomic `refresh.status.json` writes, and a plugin TUI/status line for refresh state.
- `lacode pool` / `pool watch` CLI snapshot view and pool sidebar/status plumbing (docs updated).

## [3.0.0-beta.19] — preserve same-provider standbys and lock down expert delegation (2026-12-31)

### Fixed

- Preserved/carried-over standby entries now follow the same rule as freshly selected standbys under provider diversity: they may share a provider with a primary slot, while primary/paid duplicate models and paid-winner providers are still excluded. This fixes standby collapse on degraded scans after the beta.18 change.

### Changed

- Expert agent permissions now force `edit`/`bash` to deny and deny `implement*` task delegation while keeping `explore*` allowed.
- Added regression coverage for preserved same-provider standbys, duplicate/paid exclusion, standby bucket tokens, story coverage, and expert permission enforcement.

## [3.0.0-beta.18] — standbys may share providers with primaries (2026-12-31)

### Changed

- Refresh standby selection no longer excludes providers already carrying primary slots. A spare eligible model on the same provider is valid backup capacity when the primary pool covers every available provider (the previous provider-disjoint rule left Cartyssey with zero standby slots). Already-selected primary/paid models and paid-winner providers remain excluded; standby tiers are still separate and only admitted for blocked/saturated primary capacity.
- Updated tests, README, and US-52/US-58/US-59 story contracts.

## [3.0.0-beta.17] — shared buckets no longer spread timeouts (2026-12-31)

### Changed

- Shared `b:<provider>` buckets now expand only for confirmed account-wide quota/rate-limit or auth failures. Timeouts, hangs (`hang`), unresponsive/no-answer, empty responses, context overflow, model-missing, invalid-request and unclassified provider errors cool only the affected slot (`isBucketWideReason` allowlist; unknown reasons default to per-slot).
- Per-slot failures keep their normal strike/backoff behavior; genuine shared quota/auth limits still bench the whole bucket.
- Docs updated for shared-bucket semantics; tests added proving a single-slot timeout/hang/model failure leaves sibling models routable while quota/auth still benches siblings.

## [3.0.0-beta.16] — preflight timeouts are soft, not shared cooldowns (2026-12-31)

### Fixed

- A route-preflight timeout is no longer persisted as a shared `preflight-timeout` cooldown file. It skips the timed-out slot only for that routing attempt (via a local exclusion), so a slow cold start on slot 1 cannot bench the head for 60s and cascade to later slots across every process/request. Real 429/quota/refusal errors from preflight still record their normal cooldown/strike.
- Because stop cooldowns now represent real provider refusal only, the soft timeout path leaves strike memory untouched and the next spawn retries the earlier slot in declaration order.
- Tests updated: repeated preflight timeouts create no cooldown file and report `preflight-timeout`; late provider refusals still record their real quota/limit classification.

## [3.0.0-beta.15] — context fit no longer reorders the pool (2026-12-31)

### Fixed

- Context-aware routing now uses `c:<context>` only to skip slots too small for the prompt. Among slots that are adequate, strict declaration order wins; previously the smallest adequate context was preferred, so a later 262k slot (Cartyssey slot 5/6) could outrank the earlier 1M `opencode-go` head slots even while they were available.
- Updated routing docs/tests and added a regression test where an earlier 1M slot must beat a later 262k slot for a small prompt.

## [3.0.0-beta.14] — strict declaration-order routing (2026-12-30)

### Changed

- Routing now strictly follows the ordered pool: the earliest available slot under its ceiling (and context-adequate when needed) always wins, and a later slot is used only when earlier slots are cooling/quarantined, at capacity, or too small for the prompt. Removed the caller-provider preference from `pickSlot`, route preflight and spawn routing, so an `opencode` parent no longer skips free `opencode-go` head slots to pile onto the `opencode` tail.
- Cross-protocol safety remains intact without routing preference: pooled targets strip reasoning/provenance before replay, cross-protocol errors are never strike-counted or cooled, and the failed parent/slot pair is excluded for that caller's next pick while staying usable for other parents. US-51 tests/docs updated, including a regression test for an `opencode` parent routing to the earlier `opencode-go` head slot.

## [3.0.0-beta.13] — stable copy loads the shipped provider manifest (2026-12-30)

### Fixed

- The stable refresh install (`~/.local/lib/lacode`) now resolves `provider-manifest.json` next to `provider-manifest.mjs`; previously it fell back to the built-in defaults, treating Google/Groq as shared and dropping their per-model policy and `quotaClass` metadata. The stable-layout test now asserts the new manifest entries so fallback defaults cannot mask the bug.

## [3.0.0-beta.12] — tiered pool composition and provider-diverse slots (2026-12-30)

### Changed

- Primary pool composition is now `opencode-go` head → provider-diverse middle → `opencode` tail: up to 3 Go head slots at weights 4/3/3 (capacity 7–10), one slot from each middle provider before any repeat (shared/unknown providers max 1 slot at w1/w2; per-model providers max 2 slots at w2/w1), and up to 2 `opencode` tail slots at w3 with `b:opencode`.
- Provider policy metadata classifies per-model providers (Google/Groq) separately from shared-account providers (Mistral, Cloudflare, OpenRouter, Cerebras, SambaNova, unknown defaults), with `quotaClass` controlling small-weight allocation; shared/unknown middle slots emit `b:<provider>` so one quota death benches all sibling slots together.
- Standby selection is provider-diverse round-robin, fresh healthy picks beat retained failed slots, retained weights normalize to tier caps, rendered weights are clamped with a warning, and primary output never exceeds `POOL_SIZE`.
- `opencode-go`/`opencode` are exempt from the diversity trim; T2 keeps its slot caps and whole-pool 30% weight-share safety cap. Story contracts, README, configuration docs, preset docs and tests were updated.

### Fixed

- Pool refresh no longer drops healthy `opencode-go` slots while preserving multiple weak Mistral/Cloudflare/Google slots from one provider.
- Daily-quota recovery tests no longer depend on the wall-clock being more than an hour before UTC midnight.

## [3.0.0-beta.11] — resilient pool routing, diversity and recovery (2026-12-29)

### Added

- Parallel-spawn routing safety: an in-process promise-chain mutex serializes `snapshot → pick → paid gate → acquire → spawns.set` so concurrent spawns see each other's claims (disabled with `LACODE_POOL_ROUTE_MUTEX=0`), and compare-and-acquire revalidates the chosen slot immediately before claiming (re-picking once, excluding a stale model, and re-running the paid gate if needed).
- Standby saturation admission: an available primary at its ceiling now counts as trigger-blocked, admitting standby capacity for overflow demand; overflow tie-breaks prefer a less-loaded provider before slot index.
- Quarantine recovery: quarantine now expires after a bounded TTL (6h; 1h in survival mode), answering probes clear it, quarantined models join the 15m cooldown probe, and `clearQuarantine` removes records/files.
- Refresh diversity: `enforceDiversity` caps provider weight share (≤30% unless it is the only provider) and ≤3 slots/provider, keeps standbys and paid winners on providers disjoint from primaries, relaxes the score floor by 15 when fewer than four providers are rankable, and expires `# exclude-provider: name until <date>` directives automatically.
- Survival mode: below 40% usable free slots the plugin emits one transition event, tightens cool-down probing to 5 minutes, shortens quarantine TTL to 1 hour, and prefers provider-diverse overflow.
- Observability: `pool_status` reports the usable-slot ratio, survival flag, and spawn counters (attempted/routed/no-slot/limit-failovers/cancelled-no-cause); an hourly metrics log line carries the same counters.
- Paid reserve: every `lastresort` line gets a paid variant (`paid`, `paid2`, …), reservations include estimated context cost (`paidReservationCents`), routing uses fresh in-flight snapshots, and no-routable errors name quarantined slots.
- Story US-59 and regression coverage for the new routing, selection, quarantine, survival, and paid-reserve behavior.

### Fixed

- Late or keyless abort causes are now attributed: causes are indexed by child session, a real cause arriving after the 1.5s no-cause fallback upgrades the cancelled task part within a bounded 60s window, and consumed cause entries are cleaned up.
- Pool preflight no longer falls back to a blind pick when a background probe holds `s.probing` or probing returns no outcome; it prefers a TTL-verified slot, then a usable slot not recently benched.
- README and US-52/US-54 docs now match actual behavior (auto-allowed budget-capped paid tier, multiple paid variants, diversity/directive rules, saturation admission).

## [3.0.0-beta.10] — fresh-spawn handoff receipts and realistic cooldowns (2026-12-28)

### Fixed

- Mid-work rate-limit interruptions now direct the parent to spawn a FRESH sub-agent routed by LaCode to a healthy slot, seeded from the handoff document (objective, stop point, recent activity), instead of steering it back to the interrupted `task_id`. The pause receipt suppresses the resume option while the failed slot is still cooling; the parent time-box prompt and `/paused` description were updated, and the render goldens refreshed.
- Rate-limit/quota strikes now enforce a 120s minimum cooldown floor on short provider-stated windows (honouring longer stated resets); a mid-work rate-limited slot is no longer immediately re-picked and re-cancelled.
- `daily-quota` benching now requires genuine raw provider daily wording (`rawText` plumbed through failOver, session.status retry, session.error, message.updated and probe paths). Generic quota/rate-limit, timeout, DNS, credit, reset, empty-response and scan-kept failures no longer become computed midnight-scale benches, while legacy on-disk daily records remain honoured.
- Compound provider-stated windows (`resets in ...`) now parse only the first contiguous descending h/m/s run, so trailing ids/counts no longer inflate the window.
- Pool selection: standbys tolerate a standalone one-scan transient failure streak (still excluding current-failure rows and repeated streaks); probe failures only attach `retryAfter` for genuine rate-limited rows, so credit/timeout failures no longer become long rate-limit exclusions.

## [3.0.0-beta.9] — router failover attribution and parent safety (2026-12-28)

### Fixed

- Router failovers no longer abort or block the parent session after two provider-wide quota/overload failures. The failure-streak guard treated parallel children or retries through a degraded provider as a parent loop and killed the caller (expert and root sessions were aborted mid-task); the deterministic tool-call loop guard (low-novelty repetition and step ceiling) remains.
- No-claim failover now attributes the failure to the model the error named instead of the stale model reconstructed from session history, cools the right model once (no double strike), and records the abort under the task's own key so a resumed child's cancelled part shows its real cause instead of `no cause was recorded`.
- Resumed task spawns bind their claim to the `task_id` child session, so limits on a resumed child take the owned-claim failover path.
- `identifyPooledSession` falls back to the latest user message's model when no error model is available.

## [3.0.0-beta.8] — pool routing, preflight and refresh reliability (2026-12-28)

### Fixed

- Pool routing: same-provider preference (cross-protocol replay safety) is now a soft preference. It no longer pins every spawn to a same-provider slot that is at its ceiling or lacks the needed context while another provider has an open, adequate slot. `pickTrustedSlot()` uses the same capacity-aware pick, so a background probe can no longer send all spawns to one saturated TTL-verified slot.
- Pool refresh: the selector no longer picks a model from its stale success score in the same scan that confirmed a rate limit/quota window; standbys likewise skip stale success rows. This stopped the periodic refresh from writing already-exhausted daily-quota slots into `pool.txt` and stranding them for the 24h quota cap.
- Pool refresh: a failed canary now reuses fresh scores or runs the full scan once scores are stale (instead of recycling stale scores on the retry timer indefinitely), matching US-41/US-53.
- Timer migration: when the bundle has no `scripts/refresh-pool.mjs`, it falls back to the installed stable script instead of logging `timer script not found` on every startup. Reinstalling from the stable copy also finds `provider-manifest.json` beside the script.
- Quota cooldowns now parse fractional and compound provider windows (`Please retry in 21.135242164s`, `1h27m32s`, `2hr 17min`) instead of falling back to a 15-minute/timeout guess, so per-minute free-tier limits clear on the provider's stated schedule.
- Pool reload auto-validation now refreshes quarantine state from disk before choosing models, so known-quarantined slots are not re-probed on every pool change.
- Route preflight and probes now settle immediately when a provider refusal is observed on the probe session (instead of waiting out the deadline and recording a silent `preflight-timeout`), so real 429/quota/invalid-request errors are classified and the probe budget is not consumed by internal retries.
- Docs: changing a slot's model requires an opencode restart (opencode materialises variant agent models at startup); weight/context/bucket/quarantine changes remain live.

## [3.0.0-beta.7] — provider manifest packaging, pause/sidebar hardening (2026-12-25)

### Added

- TUI: configurable accordion sidebar managed by the LaCode TUI plugin (`~/.config/lacode/sidebar.json`, overridable via `LACODE_SIDEBAR_CONFIG` / `sidebar` / `sidebarConfig`; `sidebar:false` hides content). Sections (context, review-steps, todo, files, review-files, timeline, mcp, lsp, pool-slots) support order/`enabled`/`open`, aliases, and legacy `timeline`/`reviewFiles` hide flags; built-in OpenCode sidebar content panels are deactivated while LaCode manages the sidebar (including when no sections are enabled), while `plugin_enabled` is restored for the next launch. Adds Review steps (primary `review` sessions only) and Pool slots (shared pool state) sections.
- Provider manifest: shipped `providers/manifest.json` + `scripts/provider-manifest.mjs` (packaged and copied into the flat stable refresh install) as the provider metadata source for scoring/selection; corrupt shipped manifest falls back to built-in defaults instead of crashing, and user overlays load from `~/.config/lacode/providers/*.json`.

### Changed

- Pool: paid last-resort slots now join the proactive cooldown probe only when `paidReserve` is enabled, paid budget headroom exists (including in-flight paid claims), and free/standby capacity is exhausted, so a provider-stated multi-day cooldown can clear early without spending past the paid reserve; with `paidReserve: 0` or no budget headroom, the automatic probe still skips paid slots and spends nothing.
- Pool spawner interface: agents are no longer given `pool_status` or `pool_recheck` tools (and `/pool-recheck` is removed); only bare `explore` and `implement` spawns are exposed, default spawner permissions no longer allow `basic`/`expert`, and hand-named slot/paid variants are rejected rather than coerced. Slot variant names are scrubbed from system prompts, outgoing message history, task results, and pause records. Spawner prompts now simply say to call the bare base and let LaCode route/recover; `/lacode-doctor` no longer calls `pool_status`.
- Pause shortcut: `alt+p` is now registered in an unmoded global TUI keymap layer so it works from every focused view, including subagent views with no prompt input (there is no `/pause` prompt command). Root/subagent pause now also discovers busy descendants via live session status/children, so an orphaned child whose parent task part is no longer marked running is stopped too; added `tests/tui-pause-test.mjs`.

### Fixed

- Pause: descendant/target abort failures are surfaced as warning/error toasts (including the first error and aborted count) instead of a clean “paused” success.
- TUI sidebar: `plugin_enabled` KV restore is skipped when the snapshot cannot be read safely (prevents wiping unrelated plugin flags), and review-files diff rows are sanitized/guarded so malformed entries cannot break sidebar rendering.
## [3.0.0-beta.6] — pool preflight fail-closed, true pause causes, and review staging (2026-12-24)

### Changed

- Review agent: stages one feature at a time — only the current open feature's files — on explicit user request/approval, then dequeues (pops) the next feature from the remaining features for review; the one-feature rule is in the agent description, prompt, docs and US-49 tests.
- Timeline summarizer: writes short main points (`PRIMARY <point>`, 3-10 words) with optional bullet specifics instead of named threads; sidebar navigation and docs updated to match.

### Fixed

- Pool: a cancelled task's pause receipt now names the real cause (`Interrupted (rate-limit)`, `Interrupted (context-overflow)`, `Interrupted (provider-error)`, `Interrupted (reaper)`, …) instead of always `Interrupted (unknown)`; `unknown` is reserved for a genuine no-cause cancellation. A cancelled task part that arrives before its terminal error event now uses the observed error instead of emitting the "no cause was recorded" fallback, and terminal model-missing/transient/unsupported paths record the observed cause before releasing the claim.
- Pool: `openrouter` (and its `console-openrouter` alias) are treated as shared account-wide free windows: a rate limit on one `:free` model cools the siblings, instead of routing the next spawn into the same limit and cancelling it about a second later. `opencode-go` remains per-model.
- Pool: a completed task result that merely mentions a cancellation ("Task cancelled", "task aborted") in its answer is no longer misread as a cancelled spawn. Only a bare or error-shaped task output is a cancellation signal, so a successful answer is no longer replaced with the "no cause was recorded" message or logged as `cancelled without recorded cause` in `failures.jsonl`.
- Pool: a route-preflight timeout now cools the slot for one flat `preflight-timeout` window without adding a strike. A slow or rate-limited free model that times out against the short preflight deadline is no longer escalated toward quarantine by repeated probes.
- Pool: route preflight now fails closed when the probe budget or cap is exhausted and no candidate verified. It falls back only to a TTL-verified slot or the paid last-resort slot — never an unprobed candidate — so the caller gets the actionable `no slots to route to` error instead of a spawn that dies a second later. A refusal surfacing just past the deadline (opencode retries upstream) is classified from the error text during a short post-deadline grace instead of being misread as silence; recorded strikes and flat outages clear the TTL trust, background cooldown re-admission no longer grants it, and the context autoupdate/timeline borrow paths run the same preflight before acquiring a slot. While a background probe is in flight, a spawn prefers a verified slot and logs the skipped preflight.
- Stale `.opencode/context/` instructions in the version-controlled prompt mirrors (`.lacode/prompts/{build,explore,implement,plan}.txt`) now point at the canonical `.lacode/context/` (the cartographer prompt keeps its legacy migration note), and agent permission paths in `src/agents.ts` accept `.lacode/plans/*.md` alongside the legacy `.opencode/plans/*.md`.
- `bin/oc-sync` host config push now writes the prepared/inlined `opencode.jsonc` to the host's actual `opencode.jsonc` path instead of its `oc-sync-opencode.*.jsonc` temp basename, cleans stray temp configs on hosts, and migrates a host's legacy `.opencode/context/` to `.lacode/context/` when the new path is missing (leaving it untouched when both exist).

## [3.0.0-beta.5] — error reporter, review-files sidebar, and prompt migration (2026-12-22)

### Added

- Prompt mirrors moved to `.lacode/prompts/` (canonical, shared across agents); `.opencode/prompts/` accepted only as a legacy fallback.
- Conditional OpenCode adapter: the `opencode` render target writes `.lacode/opencode/injected.json` and is emitted only when OpenCode is detected in the render root (`opencode.json`, `opencode.jsonc`, or `.opencode`); other targets remain unconditional.
- Global error reporter (`src/lib/reporter.ts`) for structured error reporting across CLI, TUI, and plugins, with secret redaction, fingerprint dedupe, toast cooldown, sinks (stderr, app log, toast, diagnostics file), env knobs `LACODE_REPORT_LEVEL`/`LACODE_REPORT_DEDUPE_MS`/`LACODE_REPORT_FILE`, and a diagnostics log (`~/.local/share/opencode/lacode/diagnostics.log` by default).
- `reviewFiles` option and "Files under review" TUI sidebar section listing the session's changed files (default on; disable with `reviewFiles: false` or `{ enabled: false }`).

### Changed

- `bin/oc-sync` now soft-migrates the local OpenCode config dir's prompt mirrors from `~/.config/opencode/.opencode/prompts/` to `~/.config/opencode/.lacode/prompts/` (backup + atomic `{file:}` rewrite + verify, legacy removed only after success), pushes hosts to `~/.config/opencode/.lacode/prompts/`, and cleans the legacy host prompt dir only after a successful push. Both legacy and new `{file:...}` prompt refs remain accepted with legacy fallback.

### Fixed

- Completion notifications: stale per-session completion markers from dead processes are now taken over (matching the pool-ready claim recovery) instead of suppressing completion notifications indefinitely; completion proof-of-work now counts observed session/message activity, not only a `busy` status event, so a plugin loaded mid-session still notifies when the task finishes while truly idle sessions stay suppressed.
- Linux GUI clipboard: `resolveClipboardEnv` (`src/lib/clipboard.ts`) and `bin/oc-notify-receiver` derive missing `XDG_RUNTIME_DIR`/`WAYLAND_DISPLAY`/`DISPLAY` (and `~/.local/bin` on PATH) in forced-command/sshd sessions so remote clipboard reads work when GUI env vars are absent.

## [3.0.0-beta.4] — configurable pause shortcut and /pause fallback (2026-12-18)

### Added

- Configurable pause shortcut: the TUI plugin option `pauseKey` sets the sub-agent pause keybinding (default `alt+p`); an empty string disables the keybinding. The pause toast names the active key.
- `/pause` slash-command fallback for pausing the viewed sub-agent when the keybinding is unavailable.

### Changed

- README documents the `pauseKey` option and the `/pause` fallback.

## [3.0.0-beta.3] — sub-agent pause/handoff, portable context map, remote clipboard bridge (2026-12-18)

### Added

- Sub-agent pause and handoff: `alt+p` pauses the viewed sub-agent (with its running descendants) or, from the root session, the newest running child task and its descendants, leaving the child's context intact. The pool hook records the interruption in an append-only pause ledger (`pauses.jsonl`, trimmed to the newest 200), writes an inline `Where it stopped` receipt with a handoff snapshot file, and tells the parent it owns the next step — resume the same child by `task_id` or start a fresh sub-agent from the handoff. `/paused` lists unresumed pauses and `/resume <task_id> [new instructions]` continues a paused child (optionally redirected) keeping its context. The primary-agent prompt rule (`TIME_BOX_PARENT_RULE`) now directs parents to read the `Where it stopped` summary, resume by `task_id` with the user's new instructions, or seed a fresh sub-agent from the handoff — never discard paused state or restart from scratch.
- Remote clipboard bridge: on a remote host, lacode's TUI PATH shim intercepts opencode's native image-paste tools (`wl-paste`/`xclip`) and fetches the desktop's clipboard image over the existing SSH notification tunnel using the reserved `clipboard-image` verb (the whole `SSH_ORIGINAL_COMMAND`), answered by `lacode receive` as one JSON line (`{"ok":true,"size":N,"data":"<base64>"}` or `{"ok":false,"error":"no-image|too-large|denied"}`). Desktop opt-in is `LACODE_RECEIVE_CLIPBOARD=1` in `~/.config/opencode/receive.env` (default off → `denied`) with an optional `LACODE_IMAGE_MAX_BYTES` cap (default 4 MiB); the remote shim is on by default and can be disabled with `LACODE_IMAGE_REMOTE_CLIPBOARD=0|false`. Size/magic validation on both ends; only clipboard images, no arbitrary file paths. Remote failures toast (no image, desktop disabled, missing tunnel setup, transport failure). Same key and `restrict,command=` line, no new ports/daemons/forwardings. Documented in `docs/TUNNEL.md`, `README.md`, and `docs/PORTABILITY.md`.
- Instruction-driven cartographer for agents without subagents or hooks (Codex, Copilot, Antigravity, generic): the primary agent maintains the shared `.lacode/context/` map itself, silently, following the embedded `context` role.
- Rendered targets now carry a `## Map maintenance` section that names the mode for the shared map (automatic hook in OpenCode, delegation to `lacode-context` in Claude Code, instruction-driven otherwise).

### Changed

- Context map moved from `.opencode/context/` to `.lacode/context/` (one shared map for all agents) with a safe one-time move-not-recreate migration and legacy read fallback; when both exist the new map wins and the legacy directory is left untouched.
- Context-map permission globs, vocabulary path resolution, and `oc-sync`/operations exclusions updated for `.lacode/context/` while preserving legacy-path fallback during migration.
- `@opencode-ai/sdk` is now a runtime dependency (pinned `1.18.34`), used for typed TUI/pause plumbing and the question-guard client.

### Removed

- Removed the `/image` and `/image-in-cb` slash commands. Image paste now uses opencode's native shortcut (Ctrl+Shift+V / paste); on remote sessions lacode's TUI PATH shim fetches the desktop clipboard image over the notify tunnel (disable with `LACODE_IMAGE_REMOTE_CLIPBOARD=0`).

## [3.0.0-beta.2] — sync-hosts timer probe fix (2026-12-18)

### Fixed

- The postpublish host sync now finds the refresh script in opencode's package-cache layout (`~/.cache/opencode/packages/@lawaty/lacode@<version>/node_modules/...`), so the per-host timer ensure runs instead of warning `NO_REFRESH_SCRIPT` on hosts using that layout.

## [3.0.0-beta.1] — pool refresh timer coverage and stale standby fix (2026-12-18)

### Fixed

- The twice-daily pool refresh timer now self-heals: the load-time migration reinstalls it when the service unit, stable script, or enablement symlink is missing, and the postpublish host sync ensures it on every host instead of relying on a once-per-version opportunistic install.
- `pool_status` structure health no longer counts standby slots against the 10-primary head/tail contract, so a correctly refreshed pool is no longer reported `BROKEN`.
- The pool refresh drops hard-failed models from the carried-over standby block instead of retaining them across degraded scans.
- A failed `loginctl enable-linger` during timer install now warns instead of failing silently.

## [3.0.0-beta.0] — portable renders and remote-env fallback (2026-12-15)

### Added

- `lacode render` renders LaCode instructions, agent roles, and portable commands for other coding agents (`opencode`, `claude-code`, `codex`, `copilot`, `antigravity`, `generic`), with marker-gated writes, pointer append behavior, `--dry-run`/`--stdout`/`--check`, and `docs/PORTABILITY.md`.

### Changed

- Tunnel remote detection now falls back to the remote-host marker `~/.config/opencode/remote.env` for unset or empty `OC_*` values (environment values still win), and a marker or environment `OC_LOCAL_USER` is treated as a remote signal — fixing VS Code Remote-SSH sessions being misrouted to the local desktop.

## [2.8.0-beta.11] — progress-based watchdog, time-boxed subagents, notification hardening (2026-12-14)

### Added

- Watchdog tiering: a tool call in flight suspends hung/stalled judgment and exempts the claim from the heartbeat TTL; a claim with no meaningful progress for 10 minutes is killed as `stalled`; the 30-minute absolute ceiling is unchanged and checked first. Progress is a streaming delta, completed tool call, step-finish tokens, completed assistant message, or todo/compaction — busy/retry pings and `session.updated` churn are not progress.
- Advisory 2–20 minute time-box rule injected into agent prompts: subagents return a coherent batch and say where to resume; primary agents size tasks in minutes and continue partial results via `task_id`.
- Notifications: a one-shot delivery health check logs and toasts when notifications cannot reach the desktop, and repeated delivery failures raise a rate-limited error toast.
- `notify` remote SSH delivery sets `ServerAlive` keepalive options and retries once without `ControlMaster` mux on a mux-related failure (never on timeout or an actionable permission prompt).

### Changed

- `README`, `OPERATIONS`, and `USER-STORIES` document the watchdog tiers, the time-box rule, and the new user stories; hang and orphan tests use streaming deltas for progress.
- `reaper armed`, `pool_status`, and abort reports distinguish `stalled` and `overran` from `hung`.

## [2.8.0-beta.10] — pooled reasoning stripped and interleaved emission disabled (2026-12-12)

### Fixed

- The `reasoning_details` guard is gateway-side and triggers on the field's presence, even an empty string, for models whose models.dev `interleaved.field` is set; a pooled subagent's own turn-1 same-model reasoning was rejected on that basis.
- Pooled targets now strip all reasoning, including same-model reasoning, and the pooled model's `interleaved` emission is disabled via `chat.params`, because opencode's `interleaved` emission adds `reasoning_details` even when empty and the gateway rejects it.
- Regression tests cover pooled same-model stripping, non-pooled preservation of same-model reasoning, last-user-target selection, `state.metadata` provenance stripping, and `interleaved` neutralization.

## [2.8.0-beta.7] — quota-aware probes, account-wide cooling, and protocol exclusions (2026-12-09)

### Fixed

- The cooldown probe now asks only a model whose window is within its final 15 minutes; daily quotas wait for their reset, and a failed probe can no longer shorten a quota window.
- Daily quota resets use the provider's stated window when present; stated limits are honoured up to 24h, including a 12h rate limit and a 429 `Retry-After`.
- Account-wide cooling applies to Cloudflare and to daily/quota errors on shared providers; `opencode-go` and `openrouter` stay per-model.
- The pool no longer retains a slot below the learned-TPM floor, and it substitutes a healthy candidate for a transiently failed middle slot when full.
- Models that reject the agent's model turn or are deprecated are recorded as hard failures and excluded from the next refresh.
- Claim release is hardened for cancelled and silent-cancel tasks, and a successful release is logged.
- The stable refresh/scorer now vendors `jsonc-parser`, so it runs outside the repo.

### Changed

- README probe/selection documentation updated for the 15-minute near-reset policy, daily-quota handling, account-wide cooling, and protocol exclusion.

## [2.8.0-beta.6] — soft ask approval per spawn for expert and basic subagents (2026-12-07)

### Changed

- Soft `ask` approval per spawn for the `expert` and `basic` subagents on all primary agents (`build`, `plan`, `ykb`, `review`); no hard deny. `basic` is now `ask` (was `allow`) and `review` adds `basic: ask` alongside its existing `expert: ask`.

## [2.8.0-beta.5] — vocab rewrite logging and generic unresolved-window rewrite (2026-12-06)

### Added

- `lacode rewrite-log path|list|tail` CLI and per-workspace rewrite logs (JSONL under the XDG state dir, including `_unresolved.jsonl`) recording outcome, attempts, vocabulary, and optional context/content.
- `--context` option on `lacode vocab-rewrite` to attach machine context to a rewrite-log entry.
- Rewrite results now carry `attempts`, `vocab`, and `durationMs` metadata.
- `COST_SOFT_RULE` appended to injected agent prompts: `expert`/`basic` subagents, paid reserve models, and browser automation require explicit per-request permission (browser automation remains separately gated).

### Changed

- Unknown or ambiguous window titles now run a generic no-vocabulary rewrite with the unresolved reason preserved in the result (no notification, no workspace guess) instead of notifying and returning the original transcript.
- A non-limit failure of the default vocab-rewrite attempt now falls back to fallback models.
- Review agent staging is soft-prohibited: `git add` prompts and is allowed only on explicit user request or approval, while staging-output redirects and other mutating git commands remain denied.

## [2.8.0-beta.4] — one ordered pool list, paid last resort, vocab map (2026-12-06)

### Added

- `paidReserve` approval-gated paid last resort (cheapest paid opencode-go, contributors included, weight-2 `lastresort` slot, default off); `injectedSlotCount` guard (routing only startup-registered variants; growth needs a restart); `vocab.md` context-map support.

### Changed

- Pool is one ordered list (legacy fallback markers folded to the tail with a deprecation warning); provider caps keyed on window shape (opencode-go + openrouter per-model/uncapped; all other providers shared, max 2); 10-slot pool; 20k learned-TPM floor; review agent never stages changes; prompt-critique includes review.

### Fixed

- Canary no longer probes the paid reserve; `--probe-models` preserves the `paidReserve` block; `readPaidReserve` fails closed on malformed JSONC; status text says FULL = at ceiling; README no longer says "Secondary pool".

## [2.8.0-beta.3] — timeline backoff and cooldown probe healing (2026-12-05)

### Fixed

- Timeline summarization no longer resumes stale pending summaries on process start; new message activity resets the summary backoff; failure backoff is now 5-60 minutes; and a degraded pool postpones summaries while preserving the pending-message watermark (`pendingMessageID`).
- Pool refresh canary skips models whose cooldown has not expired and backs off 15/30/60/120 minutes after a failed canary; a healthy canary or a full scan resets that backoff.

### Changed

- `probeMs` now gates the wake-on-activity probe; `probeMs: 0` fully disables probes; the shipped default config heals at 15 minutes.

## [2.8.0-beta.2] — YOLO auto-approves bash and timeline row fixes

### Changed

- YOLO now auto-approves `bash` commands (all commands, including git) in addition to filesystem permissions; `task`, `webfetch`, `websearch`, and `question` still prompt, and an explicit `deny` still wins.

### Fixed

- Timeline rows attach their mouse handlers via refs and wrap long row text.

## [2.8.0-beta.1] — terminal errors, pool refresh, and cancellation reasons

### Fixed

- Terminal model errors (plan-gated 403 / code 5035, 401/403/404, `isRetryable:false`) no longer retried by the timeline summarizer.
- Model-missing errors now abort the in-flight session once and spawn a bounded quick pool refresh (`refresh-pool.mjs --max 20 --no-retry`) to re-score and update the pool with available slots.
- Cancelled-task cards now show the custom `Task Cancelled by LaCode: …` cause (authenticated part rewrite) instead of bare `Task cancelled`.
- `MODEL_MISSING_PATTERN` now recognizes `Model <id> is not available on the … plan` and code 5035.

### Changed

- `LACODE_NO_AUTO_REFRESH=1` disables the automatic quick refresh.

## [2.8.0-beta.0] — filesystem-only YOLO, ykb agent, and timeline threads

### Added

- Added the `ykb` primary agent, a visible non-pooled `build` variant for unattended runs: it cannot ask questions (`question` denied), delegates exploration to the pool (direct `read`/`glob`/`grep`/`list` are denied), keeps `edit`, `bash`, web and external-directory access, and is told to decide on its own and keep going.
- Timeline threads: the summarizer now emits `PRIMARY <thread>` lines and groups each thread's bullets beneath it; a later slice continues an open thread by repeating its exact label. The sidebar shows one row per thread, newest first, and `<leader>j` / `<leader>k` / `<leader>t` move between threads and expand or collapse a thread's detail.
- Browser automation soft rule: every injected LaCode agent prompt now states that `playwright_browser_*` is never implied, requires explicit per-request permission, and is never a substitute for file or system access (US-44).
- Pool: the refresh timer runs every 12 hours and relies on `Persistent=true` to catch a slot missed while the machine was off; it deliberately has no startup trigger.
- Pool: a degraded run rechecks on a bounded 15-minute cadence (`--retry-interval`, default 900s) instead of 5 minutes, honouring a sooner stated reset.
- Pool: the canary probes only pool members that carry a cooling record, and a cross-process probe stamp stops two opencode processes from re-probing the same window.
- Pool: `score-models` probes only current pool members for the `console-openrouter` and `cloudflare-ai-gateway` gateway aliases, which mirror the OpenRouter catalogue, so a refresh no longer scans the same catalogue several times.

### Changed

- YOLO now auto-approves only filesystem/file-directory permission requests (`read`, `glob`, `grep`, `list`, `edit`, `write`, `apply_patch`, `external_directory`); `bash`, `task`, `webfetch`, `websearch`, and `question` still prompt, and an explicit `deny` still wins.
- The periodic cooldown probe runs only while a real session was active in the last 15 minutes (`idleGateMs`, 0 disables the gate). An idle host no longer spends requests re-checking cooling models; the first activity after the window triggers one pass.
- Review agent: `bash` is now a last-match table where only the read-only git/text commands run without a prompt. `git add -- <paths>`, every other command, `webfetch`, `websearch`, `external_directory` and every `task` spawn ask first, and the dangerous redirect/output/metacharacter forms are declared last so they always prompt.
- Routing preflight probes one slot at a time and re-picks from a fresh snapshot after a refusal, instead of probing a batch ahead of the first trusted slot.

### Fixed

- A scan timeout or network error no longer benches a pool member: only a scan-confirmed quota/rate limit is benched (at its stated reset, or a 15-minute fallback), so a cold boot cannot turn every slot into a cooldown.
- A cancelled task with no recorded cause now gets a fallback message and a `cancelled without recorded cause` entry in `failures.jsonl`, instead of a bare "Task Cancelled".

### Removed

- Removed the global YKB mode and `/ykb` command, including question auto-answering and instruction injection.

### Documented

- Updated `README.md`, `docs/CONFIGURATION.md`, and `docs/USER-STORIES.md` for filesystem-only YOLO, the `ykb` agent, timeline threads, the refresh cadence, the idle probe gate, and the browser soft rule.

## [2.7.0-beta.0] — prompt critique surfaces better alternatives

### Changed

- Prompt critique now leads with surfacing a materially better design, stack, tool, or decision, with its trade-off, for the user to accept or reject; the conflict and deprecation checks are now secondary.
- Added a confidence guard (no live web data: name a standard only when confident), an anti-churn guard (never push rewrites of working code), and an explicit skip of trivial or purely clarifying requests.
- The marker stays `v1`; the prefix remains idempotent and advisory.

### Documented

- Updated `README.md`, `docs/PROMPT-CRITIQUE.md`, `docs/CONFIGURATION.md`, and US-42 to describe the re-weighted behavior.

## [2.6.0-beta.1] — vocabulary-aware dictation rewrite

### Added

- Vocabulary rewrite: `lacode vocab-rewrite` reads a transcript on stdin, resolves the active workspace from `context.windowTitle`, and rewrites it with a cleanup prompt plus a `- term` vocabulary block through `opencode run --pure` using OpenCode's default model.
- Workspace map: `lacode workspaces sync|list|add|remove` maintains a deterministic `~/.config/lacode/workspaces.json` mapping normalized window titles to local or SSH workspaces and their `<root>/.opencode/context/vocab.md`; open windows and unambiguous recent folders seed it, ambiguous and unknown titles are flagged, and manual entries are preserved.
- Remote vocabulary: SSH workspaces read a local stale-while-revalidate cache at `~/.local/state/lacode/vocab-cache/`; a stale or missing cache triggers one background refresh and the read never blocks on ssh. No Hex binary is needed on remote hosts and the transcript never crosses to one.
- Model fallback: the default model is tried first with no explicit `--model` flag; on a rate limit or cooldown the rewrite falls back to non-cooling `opencode-go` pool slots in declaration order, under a 30-second deadline.
- Hex setup: documented the machine-local `hex commands init` flow and a `~/.config/hex/hex.config.ts` transform that pipes the transcript to `lacode vocab-rewrite` with `context.windowTitle`, with Hex's built-in `post_processing` disabled because the transform runs after replacements.

### Changed

- The cartographer-written `vocab.md` is now consumed by the rewrite for the active workspace instead of being synced into Hex's shared vocabulary.

### Removed

- Hex vocabulary sync: removed the `hex` plugin option and the cartographer's Hex ASR vocabulary sync (`hex vocabulary list/add/remove`); there is no shared-vocabulary upkeep and no Hex dependency on remote hosts.

### Fixed

- Fail-soft: any failure — a non-limit error, a timeout, or every model exhausted — returns the original transcript unchanged, with no partial or guessed output.

### Documented

- Updated `README.md`, `docs/CONFIGURATION.md`, `docs/CONTEXT.md`, and US-20 for the workspace map, the rewrite CLI, the remote cache, model fallback, and the local Hex transform.

## [2.6.0-beta.0] — Hex dictation vocabulary and cartographer vocab.md

### Added

- Hex vocabulary: new opt-in `hex` plugin option for syncing a Hex dictation vocabulary; it stays off unless `enabled` is exactly `true`.
- Cartographer: writes `.opencode/context/vocab.md` as a sixth, non-schema context file with one `# Vocabulary` heading, one `- term` per line, and at most 40 terms.

### Changed

- Hex vocabulary: LaCode reads `vocab.md` first and falls back to manifest-derived project and tech-stack terms. Sync removes only LaCode-owned terms, preserving manually added Hex terms.
- Cartographer: vocabulary sync is fail-soft, gated on `contextAutoUpdate`, and runs at cartographer initialization and after a successful map update.

### Documented

- Updated README, docs, user story US-50, and tests for Hex dictation vocabulary and the cartographer's `vocab.md`.

## [2.5.0-beta.0] — review agent and honest pool notices

### Added

- Review: a process-only `review` primary agent that groups unstaged files into features and walks them one at a time; it can fix findings on explicit request, never edits the context map or `AGENTS.md`, keeps no CLI or log, and leaves fixes unstaged for approval.

### Changed

- Review: replaced the CLI-based review flow with the process-only review agent that can make explicitly requested fixes.

### Removed

- Review: removed `lacode review`, `lacode review file`, `lacode review decide`, the review decision log, the `.opencode/review/` ignore rule, and the cartographer exclusion for `.opencode/review/`.

### Fixed

- Pool: the desktop notice titled "LaCode: rate limit reset" now appears only when the ended cooldown was recorded from an explicit rate limit or quota error (429, too-many-requests, rate limit, quota, budget, usage limit, free-tier limit). A cooldown recorded as provider overload now ends with a separate notice titled "LaCode: overload cleared". Other cooldown causes (outages, hangs, auth failures, empty responses) remain silent on expiry, as before. Cooldown durations and backoff curves are unchanged.

### Documented

- Review: updated README, `docs/REVIEW.md`, and `docs/CONFIGURATION.md` to describe the process-only review agent and its explicit-fix flow.

## [2.4.0-beta.2] — consistent, readable CLI output

### Added

- CLI: new zero-dependency shared terminal-display helper `scripts/cli-display.mjs` (colors, progress bars, spinners, tables, humanized ms/bytes; ES2019/Node-12-safe; TTY-gated; progress on stderr; stdout machine-readable; honors `NO_COLOR`/`FORCE_COLOR`).

### Changed

- CLI: prettier output across `score-models`, `refresh-pool`, `provider-status`, `sync-hosts`, `prune-old-events`, `retire-old-sessions`, `retire-cartographer-sessions`, `build`, `bin/lacode` (update/doctor; notify/receive/forward intentionally untouched), `bin/lacode-voice` (byte progress for model download), `bin/oc-sync` (host N/M counter + color), the benchmark, and the model-snapshot tool.
- Pool: `refresh-pool --print` keeps stdout to pool text only; scorer output is routed to stderr in print mode; `--json` paths stay valid.

### Fixed

- Packaging: published `files` now includes `scripts/provider-status.mjs` and `scripts/cli-display.mjs`.
- Pool: `refresh-pool --install-timer --stable` now also copies `probe-result.mjs`, so the stable scorer can resolve its imports.
- Tunnel: `oc-tunnel` systemd units use a dedicated SSH connection (from work since `v2.4.0-beta.1`).

### Documented

- Docs: added US-45 and updated README/INSTALL/OPERATIONS for the new CLI output behavior.

## [2.4.0-beta.1] — opt-in prompt critique for primary agents

### Added

- Prompt critique (beta): a new `promptCritique` plugin option, default `false`. When `true`, LaCode prepends a short instruction to the prompts of the primary and planner agents (`build`, `plan`, and any user-defined `basic`/`expert` present), telling them to critique the user's request against the global standards before acting and to warn plainly on a conflict without blocking or substituting their own preference. Subagents (`explore`, `implement`, `context`), the hidden `instructions` writer, and pooled variants are left untouched. The prefix is marked and idempotent, so a reload never duplicates it. See `docs/PROMPT-CRITIQUE.md`.
- Web access policy: `webfetch` and `websearch` are enabled for `build`, `plan`, `explore`, `implement`, and `instructions`, but agents must not use them unless the user explicitly grants permission for the current request. Build/plan read/glob/grep/list permissions remain denied.
- Cross-platform notification adapters: Linux freedesktop (`notify-send`, actions, close), macOS `osascript` with `terminal-notifier` fallback, and Windows 10/11 PowerShell toast; Windows sound; adapter registry/probes; `LACODE_NOTIFY_ADAPTER`; and `lacode doctor` adapter/capability reporting.

### Fixed

- Notification reliability: per-request question tracking/partial replies, stale-lookup turn guard, done-cooldown rollback, owner-aware completion markers, instance-aware claim release, notification ID recorded before the action wait (`--id-fd` with `--print-id` fallback), and plain-notice degradation on old `notify-send` without `--action`.

### Documented

- README capability row, configure-table row, a `## Prompt critique (beta)` section, a Further-reading link, `docs/PROMPT-CRITIQUE.md`, and user story US-42.

## [2.3.1] — YOLO permission handling and empty-answer scoring

### Changed

- Pool: an `empty response` now gets its own cooldown curve — 10 minutes base, doubling per strike to a 60-minute cap — instead of the generic 60-second blip. The old window was shorter than the gap between two spawns, so the strike decayed back to strike 1 and a model that kept returning nothing was re-admitted almost immediately.

### Fixed

- Pool: an empty task result is now also written to the failure journal (`failures.jsonl`) as `reason: "empty response"`, so `pool_status` and the score file can see it; previously only a cooldown file was written and the model looked like it had never failed. A completed task whose wrapper has a blank body and no `<task_result>` tag is now recognised as empty too.
- Scoring: a probe that returns HTTP 200 with a well-formed `choices` array but empty message content (or an opencode session message with no non-empty text part and no tool call) is no longer scored as `answered`. Such a model is recorded as `ok: false, reason: "empty completion"` and cannot rank. The predicates live in `scripts/probe-result.mjs` and are applied to both the direct and session probe paths.
- Refresh: a pool member retained because its provider's scan degraded but with no score row of its own is now bench-in-place (`scan-kept`) for one refresh window instead of being left fully routable. Retention is no longer a free pass back into rotation; a newly selected model on a merely unscanned provider keeps the previous behaviour.
- YOLO now relaxes permission rules (`ask` → `allow`, preserving explicit `deny`) at config load, so permission prompts — including `external_directory` and per-agent `read`/`bash` asks — are no longer raised. Failed auto-approvals are now logged instead of silently ignored.

## [2.3.0] — provider-neutral pools and wrapper-aware empty responses

### Added

- Pool: `notifyProviders` plugin option configures the default rate-limit-reset notice per provider. Absent keeps `["opencode", "opencode-go"]`; `"all"` enables every provider; `"none"` disables all; a `string[]` names provider ids. Per-slot `notify:on|off` (or JSON `notify: true/false`) still overrides the default, and invalid values warn and fall back to the built-in default without throwing.
- Pool: `pool_status` reports a provider-neutral structure line (`pool structure: N slot(s) across M provider(s); head=..., tail=...`, no intact/BROKEN verdict) when opencode-go is not available; the existing Go contract verdict is unchanged when opencode-go is available. Refresh/selection tooling keeps the opencode-go head/tail/10-slot layout only while opencode-go is available, otherwise builds a provider-neutral, score-ranked pool (`score-ranked models, small-context providers (weight 2), large-context providers (weight 1)`).

### Changed

- Pool: resolving the bundled preset or built-in fallback when none of its providers is configured in opencode logs one warning (naming configured providers and pointing at `~/.config/lacode/pool.txt` or the `models` option) and never auto-selects or routes to unchosen models.
- Credential sync: now strictly allowlist-scoped — non-allowlisted providers are never added to or overwritten on hosts, no longer defaults to `opencode-go opencode`, and an empty `OC_AUTH_PROVIDERS` skips credential sync.

### Fixed

- Pool: an empty task result is now read from the `<task_result>` body, not the raw tool output. opencode wraps every subagent answer in `<task …><task_result>…</task_result></task>`, so a blank completion arrived as a non-empty string and the empty-response failover never fired — the slot kept winning spawns while callers saw nothing. A `completed` task with no text now benches the model for `empty response` so the next spawn takes another slot; an `error` state (opencode's own DB or transport fault) is left alone and never benches a healthy model.
- Provider compat: a request rejected by the gateway's `oneOf` schema (`oneOf at '/' not met`) is replayed once with text-only `messages[].content` arrays flattened to strings; a non-text part disables the retry.

## [2.3.0-beta.8] — route preflight and quieter reset notices

### Added

- Pool: route preflight. Before a spawn is committed to a slot, the plugin asks that slot one tiny probe request; a slot that refuses (quota, auth, capability, or no answer) is benched at once and the next candidate is tried, so the caller sees one working slot instead of a trail of cancelled spawns and retries. At most three candidates and 12 seconds are spent per spawn, and a model that answered within the last two minutes is trusted without a probe. Disable with `preflightMs: 0` or `LACODE_POOL_PREFLIGHT=0`.
- Pool: `pickSlots()` exposes the ordered candidate list behind a routing decision. The ordinary pick is always its first entry, so a skipped preflight changes only speed, never the chosen slot.
- Pool: when no slot can be routed, the refusal now leads with the nearest cooldown and its remaining seconds instead of a list of every slot.

### Changed

- Notify: a rate-limit-reset notice is raised only when a cooldown expires naturally. A probe or `pool_recheck` re-admission is silent, and repeat notices for the same model are throttled to one per 30 minutes.
- Notify: permission popups are suppressed while YOLO is enabled. Stored global config wins; the `yolo` plugin option is only the fallback default.

### Fixed

- Tests: the story suites isolate the pool state directory, so a developer's live cooldowns cannot decide whether a story can spawn; the notify suite isolates `XDG_CONFIG_HOME` for the same reason.
- Tests: the remote-SSH fixture links the package's only runtime dependency (`jsonc-parser`) so the installed-shape check works from an otherwise-empty fixture.

## [2.3.0-beta.7] — transient upstream faults and leaner timeline entries

### Changed

- Pool: flaky upstream and infrastructure failures (5xx, streaming and internal server errors, DNS and socket failures) are classified as transient upstream faults and cooled briefly, instead of being benched for hours as a capability mismatch.
- Timeline: the summarizer instruction is shorter and records only decisions, findings, and stages of project work. Session narration, question options, and component-level detail are excluded.
- Docs: the README documents the secondary pool, autonomy modes, and the pool options that already shipped.

## [2.3.0-beta.6] — fallback capacity and honest failure benching

### Added

- Pool: `pool.txt` now supports a fallback section (`# --- fallback ---`) used only when no primary slot is usable. Fallback candidates are score-ranked and must spend a different quota window from every primary slot; a seat carries weight 2 (was 1), a provider may contribute up to two models, and up to five fallback seats are kept.
- Pool: `pool.txt` supports `# exclude-provider: name[,name]` in its header. A listed provider is never probed and is removed from the primary selection, the fallback selection, and the retention source. The header survives refresh, so the exclusion persists; deleting the line re-admits the provider.
- Pool: slots accept `ceil:<max-parallel>` as a hard concurrency cap (the pool's capacity is the sum of ceilings) and `c:<context>` as a context fact. The status output shows the ceiling when it differs from the weight and tags the fallback section.
- Pool: consecutive-failure streaks are carried in `model-scores.json`, so a model that keeps failing can be retired instead of retained indefinitely.
- Provider compatibility: the transport retries the identical replayable request up to three times when `opencode.ai/inference` answers HTTP 400 "`summary` is not a supported value for `reasoning_display`". It is a flaky upstream, no client field changes the rate, and the model is never disabled or dropped.

### Changed

- Pool: a model whose current probe is a transient failure is retired after three consecutive failing scans (`MAX_TRANSIENT_STREAK`); a successful scan resets the streak.
- Pool: the refresh's `scan-kept` bench now spans the six-hour refresh interval instead of 45 minutes. A successful probe clears only a `scan-kept` record; runtime strikes (`rate-limited`, `no answer`, `provider error`, ...) keep their escalation count.
- Pool: `API budget exhausted`, `quota exhausted`, and bare credit/billing failures are classified as credit, and credit exhaustion now vacates the slot instead of retaining a dead seat. A later answering scan re-admits the model.
- Pool: a terminal session error that is not a recognised model signal now benches the model on the ordinary strike curve instead of only being logged. `MessageAbortedError` (a user interrupt or the pool's own failover) is never counted as a model failure.
- Pool: `budget exhausted` is recognised as a quota reason, so it takes the longer quota cooldown curve.
- Pool: the scorer deliberately does not include `rate-limited` in the provider breaker. A 429 answers in milliseconds, and truncating on it leaves the provider's pool members unscanned, so their failure streak could never advance.

### Fixed

- Pool: an upstream model served by two provider aliases (`openrouter/...` and `console-openrouter/...`) no longer occupies two primary slots when the model id past the provider prefix is identical.
- Pool: the `reasoning_display` 400 is classified as a transient upstream fault (`upstream-transient`) and cooled for one short minute instead of being misread as a capability mismatch and benched for six hours. A genuinely unsupported parameter is still benched as `invalid-request`.
- Pool: `pool_status` judges structure on the primary pool and tags the fallback section, so a fallback line no longer looks like a broken tail.

## [2.3.0-beta.5] — bench in place, cheap recovery, visible slots

### Added

- Pool: selection retains current pool members unless the run proved them hard-dead (gone, credential, agreement, credit). Head and tail are never vacated by a failed scan; a healthy-but-capped model is still decided by the caps, and a catalogue removal on a clean scan vacates the slot.
- Pool: the refresh benches kept-but-transiently-failed members in place with a flat `scan-kept` cooling record (never a strike) and clears stale benches for members that answered. The runtime re-admits a benched model on the first answering probe.
- Pool: degraded retries run a canary over the current members first (`--canary`) and scan fully only when one stops answering. The scorer learned `--probe-models`, `--deprioritize-providers`, `--current-pool`, and `--out` to support it.
- Pool: the status page is now hint-only. Sick providers probe last; nothing is ever skipped or benched because of the page.
- Pool: `pool_status` shows each cooling slot's absolute expiry, the structural verdict (head/tail/count vs the 10-slot contract), the last refresh age, and the live status hint.

### Changed

- Pool: per-request probe deadline is 12 seconds (was 45); `--timeout MS` still overrides it.

## [2.3.0-beta.4] — status never benches, structure is the contract

### Fixed

- Pool: only a hard outage (a gating `go`/`free` service reporting `down`) with a structurally intact pool may skip a refresh scan. A mere `degraded` never skips, because models routinely answer while the status page says degraded. Paid-tier (`payg`) and roll-up (`inference`) components can no longer freeze the free pool.
- Pool: the fail-closed guard now enforces structure, not just count. A selection that drops the opencode-go head or the opencode tail is refused even at full count, and the keep threshold is anchored to the contract pool size (10) instead of the current file, so repeated writes can no longer ratchet the pool down. `--force-write` overrides the guard for a genuinely changed catalogue.
- Pool: per-request probe deadline is 12 seconds (was 45), so a flapping provider stretches a scan far less; `--timeout MS` still overrides it.
- Pool: a failed scorer run or a refused write now schedules a 5-minute recheck like every other failed run, instead of waiting for the next 6-hour slot.

## [2.3.0-beta.3] — persist autonomy modes in global config

### Changed

- Modes: YOLO/YKB modes now persist in the lacode plugin options inside the global `opencode.jsonc` (single config file, comment-preserving edits).

### Removed

- Modes: removed `~/.config/lacode/modes.json` and `LACODE_MODES_FILE` seeding.

### Fixed

- Build: externalized the `jsonc-parser` runtime dependency.

## [2.3.0-beta.2] — degenerate refreshes never shrink the pool

### Added

- Pool: the refresh checks the live opencode status (`https://status.opencode.ai/api/status`) before scanning. When opencode's serving path (`inference`, `go`, `free`, `payg`) reports degraded and the current pool is intact, the scan is skipped, the pool is kept untouched, and a recheck is scheduled in 5 minutes. The signal is cached for 5 minutes and an unreachable status endpoint never blocks a refresh.
- Pool: the refresh writer now refuses any selection below half the previous pool (minimum four slots). A degenerate scan keeps the previous `pool.txt`, logs the refusal, and schedules a 5-minute recheck. A thin or missing pool is always allowed to recover.
- Pool: after any failed run, the recheck happens within 5 minutes even when the stated reset is hours out; a sooner provider reset is still honoured.

### Changed

- Pool: the transient retry cadence while degraded is 5 minutes instead of waiting out the full stated reset, so recovery is detected on the next recheck rather than the next 6-hour slot.
- `refresh-pool --install-timer --stable` now also copies `scripts/provider-status.mjs` to the stable lib dir.

## [2.3.0-beta.1] — provider degradation backoff

### Added

- Pool: a provider is now treated as degraded when two distinct models on it fail with transient, non-quota errors inside ten minutes. Every slot on that provider is benched for one flat 30-minute `provider-degraded` window (never a strike), `pool_status` names the provider, and a probe re-admits a model as soon as it answers. A single model failure keeps the existing 60-second flat outage window.
- Pool: `npm run score` stops probing a provider after three consecutive provider-level timeouts or network errors, keeps its previous rows, and warns that the provider is degraded. The scan budget is reserved for healthy providers.
- `oc-sync`: the local `file://.../lacode/dist/index.js` plugin entry is rewritten to the published `@lawaty/lacode@<version>` spec before syncing, so a remote host never receives a path that only exists on the development machine.

### Changed

- Pool: a flat outage window can now be longer than 60 seconds for a provider-wide degradation; it still never enters the strike memory, so recovery starts clean.

### Fixed

- Pool: repeated timeouts on a degraded provider no longer re-probe every model every few minutes or inflate each model's strike count.

## [2.3.0-beta.0] — reliable pool refresh, autonomy modes, and empty-response failover

### Added

- Modes: YOLO (`/yolo`) approves permission requests that would ask, while an explicit `deny` still wins; YKB (`/ykb`) tells the agent not to ask and answers questions with the `(Recommended)` option (or the first option when none is marked); `/modes` shows both. The `yolo`/`ykb` options only seed the live file, and toggles apply without a restart. (US-37, US-38)
- Pool: an empty task result is now a failure. The model is benched for `empty response`, the task result explains the bench, and the next spawn routes to another slot. This fixes the “routed only to one slot, and it returns nothing” case. (US-4)
- Pool: the refresh now runs every 6 hours and also after a startup, so a run killed by a reboot is retried. A `--budget-min` wall-clock budget (default 30) writes what was measured, core providers are scanned first, and unscanned or truncated providers keep their previous rows. (US-39)
- Pool: one shared failure classifier (`credit`, `rate-limited`, `agreement`, `credential`, `not-served`, `timeout`, `network`, `server`) is persisted as `status`/`kind`. Transient rows with no reset get a 45-minute retry, and per-provider warnings name the dominant failure.
- Pool: a refresh lock serializes the 6-hour run and transient retry timers; a lock left by a dead PID is reclaimed.
- Pool: a slot can carry a tokens-per-minute budget (`tpm:`), and the router keeps a learned TPM record; a sub-threshold slot is dropped with a warning instead of being sent a task it cannot finish.
- Config: `contextAutoUpdate: false` disables the automatic context-map refresh.
- TUI: `/yolo`, `/ykb`, and `/modes` commands.

### Changed

- Pool: the last slot is now a reserved `opencode` (Zen) slot at weight 2, so a full field of other providers cannot squeeze Zen out.
- Pool: a transient failure keeps the last measured rankable row in `model-scores.json` instead of erasing it on the next write.
- Pool: routing never falls back to a cooling or unavailable slot. When no slot is usable, the spawn fails with a message naming every cooling slot and its reason; a reaped model refuses routing until its cooldown lapses.
- Timer: the service has no start timeout, and the timer has a 5-minute startup catch-up trigger in addition to the 6-hour calendar.
- Event fan-out: a failing plugin event handler is logged once per minute with its message and stack instead of being silently swallowed.
- Timer migration: resolves a real `node` binary when the host executable is not named `node`.
- Notifications: `dispose` clears pending claim-release and popup timers.

### Fixed

- Pool: empty task results were treated as successes, so the same empty model kept winning every small task.
- Pool: a killed refresh wrote nothing; partial scans now keep the previous pool and the next run is triggered after a reboot.
- Docs: USER-STORIES covers the refresh and empty-response behavior (US-39), and US-4/US-5 no longer claim the pool never refuses work.

## [2.2.0-beta.0] — context-aware pool routing

### Added

- Pool: context-aware routing. `pool.txt` lines carry a `c:<context>` token, and the router prefers the smallest model whose context fits the task prompt, so large-context models are reserved for large tasks.
- Pool: `npm run score` probes providers with no direct HTTP endpoint (or an unexpanded `${...}` URL) through the local opencode session, and considers catalogue-priced models on providers other than `opencode`/`opencode-go`, whose credits cover them.
- Pool: a rate-limit reset or a `402 out of credits` answer schedules a transient retry; a transient failure keeps the model's previous score until the retry.

### Changed

- Pool: the context floor is now 100k. Slots are ordered as `opencode-go` (weight 4), small-context providers (weight 2), large-context providers (weight 1), and at most one `opencode` model last.
- Pool: small-context models are preferred for ordinary work; large-context models are used when the estimated task size needs them or when small slots are full.

## [2.1.0-beta.0] — every provider counts, and the timer installs itself

### Added

- Pool: `npm run score` scans every configured provider in one `opencode models --verbose` call. `--min-context` (default 200000) and `--min-score` (default 60) exclude weak models, and both floors are recorded in `model-scores.json`.
- Timer migration: plugin startup installs or refreshes the pool-refresh systemd user timer once per package version, from a stable copy at `~/.local/lib/lacode/refresh-pool.mjs`. Opt out with `LACODE_NO_TIMER_MIGRATION=1`.
- `scripts/refresh-pool.mjs --install-timer --stable` installs that stable timer by hand.
- Timeline: a root `task` part expands into the child session's title and outcome, and `NO_PROJECT_CHANGES` is the explicit success token for a summary that found no project changes.

### Changed

- Pool: `scripts/refresh-pool.mjs` rebuilds `~/.config/lacode/pool.txt` from the best scored models across all providers — every opencode-go model at weight 4, then the best `10 - n` others at weight 2. Unscored/paid lines are no longer preserved.
- Pool: the refresh timer runs daily at 01:00 with no randomized delay; the 15-minute in-process cooldown probe is unchanged.
- Timer units are written atomically, and the installer enables user linger best-effort.
- Timeline: side-maintenance sessions and their tool parts are excluded from the summarizer prompt and the rendered timeline; an empty summarizer reply is now a failure instead of an empty success.

### Fixed

- Timeline: a `NO_PROJECT_CHANGES` slice still advances the durable cursor, and `/reprocess-timeline` no longer aborts on it.

## [2.0.0-beta.0] — The timeline remembers, and the map has one job

### Added

- Durable timeline state: each session's cursor, pending flag, failure count, and next retry time are written beside the timeline JSONL. Pending work resumes after a restart, a successful summary with no bullet text still advances the durable cursor, and deleting a session removes both files.
- Exponential backoff for failed timeline summarizations. A failure marks the slice pending and schedules a retry; repeated failures grow the wait up to a cap; an idle event during the wait re-arms the timer instead of bypassing it.
- `timeline.retryMs` and `timeline.maxBackoffMs` options.
- User stories US-35 (a timeline survives a restart and resumes unfinished work) and US-36 (a failed timeline summary retries with backoff), with story tests in `tests/stories/j-timeline-reliability.test.mjs`.

### Changed

- The `.opencode/context/` map is now five navigation files only. The cartographer no longer creates or maintains `active.md`, the context plugin no longer normalizes a backlog, and `/context-init` and `/context-review` no longer mention one.

### Removed

- `src/lib/active-backlog.ts`, the `.opencode/context/active.md` map file, and its finished-task retention window. The timeline is the single record of work in flight.

## [1.3.1] — reprocess-timeline rebuilds the caller's timeline, and the pool refreshes daily

### Added

- Pool: `scripts/refresh-pool.mjs` rebuilds `~/.config/lacode/pool.txt` from the score output — opencode-go free models first, preserved unscored providers in the middle, the best opencode model last — with an atomic, fail-closed write. `--install-timer` installs a daily systemd user timer; `--from-scores` reuses an existing `model-scores.json`.

### Fixed

- Timeline: `/reprocess-timeline` now runs inline (`subtask: false`) instead of in a child session, so `timeline_reprocess` rebuilds the caller's timeline rather than the child's.

## [1.3.0-beta.9] — a timeline reply without bullets still lands

### Fixed

- Timeline: a summarizer reply that arrives only as reasoning content is now read, so a rebuild no longer produces an empty timeline.
- Timeline: a non-bulleted summary is salvaged into entries instead of aborting the rebuild with `no bullet lines`.
- Timeline: summarizer failures now report the underlying message instead of `[object Object]`.

## [1.3.0-beta.8] — a blocked child is never silent

### Added

- **Provider compatibility: object-shaped reasoning no longer crashes a spawn.** OpenAI-compatible gateways that stream `choices[].delta.reasoning` as an object (`{ encrypted_content, content, summary }`) are normalized to the string opencode's chunk schema expects, so the spawn survives the first reasoning chunk instead of dying with `invalid_union`.
- **Pool: the rate-limit-reset notice is on by default only for `opencode` and `opencode-go` slots.** Every other provider stays quiet unless its slot sets `notify:on` on the `pool.txt` line (or `"notify": true` in `pool.json`); `notify:off` silences an `opencode`/`opencode-go` slot, and a model listed on several lines is announced if any of its slots is on (US-34).

### Changed

- **Build agent prompt: delegation is now the default.** The root agent's prompt carries the delegate-first gate and hard rules requiring a `task` spawn before repository inspection or edits, with bash reserved for applying and verifying a subagent's result.
- **`score-models`: probe `opencode`/`opencode-go` through a local `opencode serve --pure` session** instead of direct HTTP, and restrict candidates to concrete text chat/completion models (media generators, safety classifiers and OpenRouter meta-routers are skipped).
- **Cancelled tasks now surface their reason via a toast** when the task card cannot be rewritten (no `part` sub-client or an unauthenticated PATCH), so the user still sees why the slot was aborted.
- **Publishing now syncs the config tree too.** `postpublish` runs `scripts/sync-hosts.mjs` and then the repo's `bin/oc-sync`, so a release deploys both the registry package and the working config without a second manual step.

### Fixed

- **A subagent blocked on a permission or question now notifies.** Every subagent outcome used to be suppressed, so a permission prompt in another project could be completely silent; `done` and `error` remain suppressed (US-12, US-25).

### Documented

- **README / CONFIGURATION:** per-slot `notify` semantics and provider-based defaults (US-34).
- **USER-STORIES:** US-34 added; US-12 and US-25 now record that a blocked subagent still notifies.

## [1.3.0-beta.7] — only a rate-limit reset speaks

### Changed

- **The slot notice is now a rate-limit reset notice, not a generic "slot
  ready".** It fires only when a slot that was cooling for a quota/rate-limit
  reason becomes usable again — either because its window lapsed or a probe
  found it answering. Outages, auth failures, missing models and other
  non-quota cooldowns no longer raise it, which is what made it frequent. The
  title is `LaCode: rate limit reset` and the message says the rate limit has
  reset.

## [1.3.0-beta.6] — a recovered slot says it is ready

### Added

- **A desktop notice when a cooled slot returns to the pool.** A probe that
  clears a cooldown, and a cooldown whose window simply runs out (watched every
  15s; `expiryMs` tunes it, `0` disables it), now raise one `LaCode: slot ready`
  notification naming the recovered model or models. The notice is claimed per
  model across processes, so several opencode processes sharing one pool speak
  once, and auth/missing-model windows are never announced as "ready" because
  time does not fix them.
- **`notifyDesktop()` for notices that are not tied to an agent session.** It
  owns the one impure step — finding the helper and spawning it fire-and-forget
  — and the session notifier now shares that helper lookup instead of keeping a
  second copy.

## [1.3.0-beta.5] — the timeline sidebar renders and updates

### Fixed

- **The timeline panel was never shown in the TUI.** Its slot registration sat
  at the end of the voice plugin's setup, after the recorder, daemon and keymap
  work, so an early return or a failure anywhere in that path skipped it. It is
  now registered first and independently of voice, including when voice is
  disabled with `enabled: false`. A registration failure is logged instead of
  being swallowed.
- **The panel could not update once rendered.** Its rows were driven by
  `solid-js` signals, but the TUI gives the plugin a different Solid instance
  from the renderer's, so signal updates never reached the screen: the panel
  stayed on "No timeline yet" even while the JSONL file grew. The rows are now
  static `text` renderables whose `content` is written on a one-second timer
  through the renderable itself, which is independent of any Solid instance.

## [1.3.0-beta.4] — session events count as life, and the timeline builds on idle

### Fixed

- **The hang reaper now treats opencode session and task events as proof of
  life.** A pooled claim was only kept off the silence clock by message traffic.
  `session.status` (`busy`/`retry`), `session.updated`, `todo.updated`,
  `session.compacted`, `permission.asked` and `question.asked` now refresh the
  same activity clock, so a session opencode is actively working on is not
  condemned as hung. The two existing bounds are unchanged: a genuinely silent
  task is still reaped after the idle window, and `MAX_CLAIM_AGE_MS` still kills
  a task that never goes quiet.
- **The timeline is built when a session goes idle, not only after the
  five-minute debounce.** Pending work is flushed on `session.idle`, so a short
  or one-shot run gets a timeline before the process can exit. The timer remains
  the debounce for an active session.
- **The timeline keeps the session title.** Only the first tick fetched session
  info; every later summarizer prompt said "Session: untitled". The title is now
  carried on the per-session state.
- **A failed timeline summarization is logged with a level opencode accepts.**
  The call passed the message as the log *level*, so the runtime rejected the
  payload (`Expected "debug" | "info" | "error" | "warn"`) and the failure was
  invisible. Failures now log at `warn` with a message, and the no-bullets line
  at `debug`.

## [1.3.0-beta.3] — the 1.3.0-beta.2 notes

### Changed

- **Republished so the published tarball carries the 1.3.0-beta.2 changelog
  entry.** No runtime change: the code is identical to 1.3.0-beta.2.

## [1.3.0-beta.2] — a reason that survives, and a timeline that ships

### Added

- **A durable failure journal.** Every failed or cancelled spawn appends one JSON
  line to `failures.jsonl` in the pool state directory: timestamp, source, base,
  slot, model, reason, elapsed time and the error text. `pool_status` prints the
  last five under `recent failures:`, so a slot that dies without a cooldown is
  no longer invisible afterwards.

### Changed

- **A spawn the pool did not abort now records why it died.** An unclassified
  `session.error`, or an assistant message error matching no known class, used to
  release the claim and say nothing. It now records the slot, model and error
  text, and the cancelled task card is rewritten with that reason. A stop the
  user presses still produces no record and no rewrite, because it raises no
  session error.

### Fixed

- **The cancelled-task rewrite was unauthenticated.** It hand-rolled a `fetch`
  PATCH and read `OPENCODE_SERVER_PASSWORD` from the plugin's own environment —
  but that variable exists only in the server process, so the request always went
  out unauthenticated and a password-protected server answered `401`. The reason
  was then dropped and the caller saw a bare `Task cancelled`. The rewrite now
  goes through the injected client's part update, which is already authenticated;
  the raw request remains only as a fallback for a runtime without it.
- **The timeline sidebar was never bundled.** `src/tui/timeline.tsx` was added in
  1.2.0 but never imported by the TUI entry point, so `dist/tui.js` contained no
  reference to it and no published version shipped the panel: it worked only on a
  machine whose `tui.json` pointed at the raw source file. The TUI entry now
  composes it, `solid-js` and `@opentui/solid` are treated as host-provided peers
  instead of being bundled, and the automatic JSX transform is enabled so the
  `@opentui/solid` pragma is honoured rather than silently compiling to
  `React.createElement`.

## [1.3.0-beta.0] — provider readiness, timeline roots, and a reason on cancelled tasks

### Added

- **The pool gates slots on provider readiness.** Before routing, LaCode asks
  opencode which providers are connected and which carry credentials, then
  excludes slots whose provider is unconfigured or unauthenticated. Readiness
  fails open until the first successful probe, so an offline start still routes;
  `pool_status` names the provider to log in to.
- **`/reprocess-timeline` rebuilds the root session.** A reprocess started from a
  subagent walks the `parentID` chain (with cycle protection) and summarizes the
  root session, instead of only the child it was invoked from.
- **Host sync merges a Cloudflare Workers AI provider.** `bin/oc-sync` reads
  `CLOUDFLARE_ACCOUNT_ID` (or derives it from the local provider URL) and merges
  the provider into each host's `opencode.jsonc` after the auth sync; existing
  providers are preserved and the write is backed up.
- **`OC_AUTH_PROVIDERS` can come from the env file.** The post-publish host sync
  falls back to `~/.config/lacode/env` when the variable is unset.

### Changed

- **A pool-cancelled subtask now carries its cause.** The bare `Task cancelled`
  card is rewritten in place to `Task Cancelled by LaCode: <cause>` — slot,
  model, elapsed time, failure kind and claim state. The old warning toast is
  gone; the reason lives on the task itself. The rewrite is best-effort: if
  opencode rejects the part update, a warning is logged and the original text
  stays.
- **A model that disappears is benched, not retried forever.** A terminal
  model-not-found error cools the model for the cap and releases the claim.

### Fixed

- **Startup no longer waits on the provider endpoint.** The config hook used to
  await `client.provider.list` while opencode was still bootstrapping the same
  instance, which deadlocked startup. The first spawn now refreshes readiness
  before routing, and `pool_status`/`pool_recheck` still force a refresh.
- **A terminal session error, or an abort that does not confirm, releases the
  claim** instead of holding it until the reaper.

## [1.2.0] — voice, a per-session timeline, and a pool without a cap

### Added

- **Voice control for the TUI.** `lacode-voice` runs a local daemon that captures
  audio, transcribes it through Groq, and forwards prompts to the TUI over a
  loopback-only control socket. Wake-word detection is optional: the Vosk and
  Porcupine engines, the recorder and the audio capture path each degrade
  gracefully when their native dependency, key or device is missing. The daemon,
  transport and audio code live in `src/voice/`; the TUI is published as the
  `./tui` export.
- **A per-session timeline.** `src/plugins/timeline.ts` summarizes a session's
  transcript into an append-only JSONL file under
  `~/.local/share/opencode/lacode/timeline/`, and `/reprocess-timeline` rebuilds
  it from the full transcript through the `timeline_reprocess` tool. Internal
  summarizer sessions stay out of notifications.
- **`npm run score`** probes every cost-zero model the configured providers
  serve, scores context, output, speed and reliability, and suggests a pool
  order. Results are written to `~/.config/lacode/model-scores.json`.

### Changed

- **BREAKING: Slot routing is one pass, and the four-slot cap is gone.** A
  slot's `weight` is now its cap, not half of a two-pass budget: the pool fills
  each slot to its weight in declaration order in one pass, then overflows to the
  least-loaded slot. Every line is a slot, and a model may repeat — each line
  adds seats at its position. A preset tuned for the old two-pass behaviour sees
  roughly half the concurrency it did before; to restore it, double the weights
  or list a model again.
- **The pool hot-reloads a bucket-only edit.** Changing only a slot's `b:` bucket
  now counts as a change and re-validates the table.
- **A stated `Retry-After` is honoured up to six hours**, instead of being
  clamped to the fifteen-minute backoff cap.

### Fixed

- **A voice daemon shutdown waits for the transcription in flight**, and manual
  recording is bounded at two minutes instead of growing without limit.
- **The voice control socket stays on loopback** unless a non-local bind is
  explicitly opted into, and the wake engine treats an empty environment value
  as unset.
- **The timeline strips terminal control sequences** before rendering model
  output, and shares its session state across a double-loaded plugin.

## [1.1.0] — a map contract, feedback, and host credential sync

### Added

- **A one-time feedback hint, the `lacode feedback` command, and GitHub issue
  templates.** The hint is local only: no telemetry, no analytics, and it sends
  nothing anywhere. It shows at most once, only when a TUI sink exists, and a
  toast that fails does not consume it. Opt out with `feedbackHint: false` or
  `LACODE_NO_FEEDBACK_HINT=1`; the flag is
  `~/.local/share/opencode/lacode/feedback.json`.
- **The post-publish host sync now syncs provider credentials.** After
  `npm publish`, `scripts/sync-hosts.mjs` copies the allowlisted providers from
  the local opencode auth store (`OC_AUTH_PROVIDERS`, default
  `opencode-go opencode`) to each host, keeps host-only providers, and writes
  the remote `auth.json` atomically with a timestamped backup.

### Changed

- **The context map has one entry schema, a per-file budget and a per-file
  lifecycle.** Every navigation entry is a provenance marker (`[binding]`,
  `[provisional]` or `[disputed]`), a rule of at most three non-blank lines, and
  a `— See <path>[ §Section] (verified YYYY-MM-DD)` pointer. No Context /
  Decision / Consequences / Alternatives blocks. Every file has a hard cap in
  non-blank lines (architecture 150, contexts 200, conventions 150, workflows
  150, decisions 120, active 60). The 30-day provisional window generalises the
  active backlog's 7-day finished-task window; binding and disputed entries are
  exempt, and an entry whose source is gone is never auto-dropped.
- **The prompt now lives in `src/lib/cartographer-prompt.ts`,** with the tracked
  copy at `.opencode/prompts/context.txt`; a test pins equality so a reviewer
  reads the text the model actually runs.

### Fixed

- **`LACODE_SYNC_DRY_RUN=1` no longer contacts a host.** It used to print the
  plan and then SSH to every host to exercise the credential helper when a local
  auth store existed, which sent provider credentials during a “dry run”. It now
  reads only the local plan and prints the auth summary; no SSH and no `npm view`.
- **The post-publish host sync accepts a real `opencode.jsonc`.** Comments and
  trailing commas no longer make a host fail as “config not normalized
  (unparseable)”.
- **A constraints file is no longer a deliberation ledger.** `decisions.md` is
  capped, decision-record blocks are a schema violation, and the prompt tells
  the cartographer to state the constraint and point at the page that owns it.
- **Restatement and drift are now reported instead of silently trusted.** After
  every run the map is audited for dangling paths/sections, a numeric claim
  absent from its cited source, a possible negation conflict, a source modified
  after `verified`, tables/fenced blocks/verbatim spans, duplicate rules,
  archive-of-record language and charter degeneration. The audit is
  **report-only**: it never rewrites a claim and never deletes content with no
  source, because the map may be the only copy and the page may be the stale
  side. A failure is a loud `context map validation failed` error.
- **The lifecycle no longer belongs to one file.** `active.md` still uses its
  seven-day finished-task window; every other file now expires provisional
  entries after 30 days, and only when the cited source still resolves.

## [1.0.3] — one notification even when the plugin is loaded twice

### Fixed

- **A question or permission popup is raised once when two LaCode instances share
  a process.** opencode auto-discovers every file under
  `~/.config/opencode/plugins/`, so a host that also lists `@lawaty/lacode` in
  `opencode.jsonc` loaded two copies. `done` was already deduplicated by the
  completion marker, but the notification claim treated any claim holding our
  own pid as ours — indistinguishable between two instances in one process. The
  claim now carries a per-instance token, so the second instance loses while the
  same instance may still raise a new prompt.

### Changed

- **Publishing syncs the published version to every host.** `postpublish` runs
  `scripts/sync-hosts.mjs`: it installs `@lawaty/lacode@<version>`, normalises
  each host's config to a single LaCode entry (preserving its options), disables
  stale auto-discovered shims, and warns when a host cannot run the helper.

## [1.0.2] — the permission chime plays when the popup appears

### Fixed

- **An actionable notification no longer delays its sound until it is answered.**
  `sendLocal()` played the chime after `notify-send` returned, but an actionable
  send (`--action` implies `--wait`) blocks until the user clicks a button or
  dismisses the popup. The chime therefore played at click time — and never at
  all when the popup was left alone — which made permission sounds look
  intermittent. The sound now starts before the notifier runs, and a test pins
  the order with a blocking fake notifier.

## [1.0.1] — notification sounds you can hear, and a title that names the workspace

### Fixed

- **Notification sounds play again.** The plugin preferred the bash `oc-notify`
  helper, which discards the sound field, so a chime was never played on that
  path; it now prefers the lacode CLI, whose `sendLocal` plays
  `sounds/<outcome>.wav`. The bash helper stays as a last-resort fallback.
- **The four chimes survive a suspended sink.** Each WAV was 0.20–0.32 s at 42%
  full-scale, which a suspended Bluetooth output swallowed whole while the link
  woke. They are now 1.0–1.46 s at 90% peak, and a test pins both the duration
  and the peak so the regression cannot return.
- **A popup no longer fades on its own.** `interacted` is scoped to the popup it
  was set on: a new popup starts un-interacted and auto-dismisses only when the
  user interacts in that session while it is live. Previously every popup in a
  session the user had ever typed in closed after five seconds.
- **The published `bin` entry uses the `./dist/…` form** the packaging check
  requires, so the release tarball passes its own adoption test.

### Changed

- **Notification titles name the workspace as well as the session.** The title
  is now `{workspace} - {session}`, where the workspace is the basename of the
  session's directory, falling back to the plugin directory. The popup header
  stays `LaCode`. Internal cartographer sessions are still suppressed, because
  the check runs on the session title before the prefix is added.

## [1.0.0] — images, ordered slot fill, and a limit that fails over

### Added

- **Image attachments from the clipboard or from files.** `/image-in-cb` reads
  the system clipboard through `wl-paste`/`xclip` on Linux, `pngpaste` on macOS,
  or PowerShell on Windows, and `/image` attaches one or more image files. Paths
  honour quotes, `~` and globs; identical bytes are deduped within a message;
  each file is capped at 4 MiB, at 10 images, and at 20 MiB total. Images are
  archived content-addressed under `~/.local/share/opencode/lacode/images` and
  delivered to the model as `FilePart`s. Configure with `imagePaste`
  (`enabled`, `maxBytes`, `maxImages`, `dir`) or `LACODE_IMAGE_DIR`.
- **A system-prompt guard against slot-variant names.** Every system string is
  scrubbed by `scrubSlotNames()` before the model sees it, so a stale prompt
  cannot teach the model `explore-1` and friends. The transform logs once when
  it has to strip a literal.

### Changed

- **Slot routing fills slots in declaration order in up to two passes.** A
  slot's `weight` is its active-session budget for one pass. Pass 1 fills each
  usable slot to its weight in declaration order; once every usable slot has
  reached its weight, pass 2 fills each to twice its weight. Live claims decide
  the next slot, a released claim immediately reopens its slot, and overflow
  goes to the least-loaded usable slot. There is no stored position.
- **A hand-named slot variant is coerced to its base, not refused.** The task
  hook rewrites `explore-1` to `explore` before routing, so a caller cannot pin
  a provider or skip ordered fill. Injected agent prompts no longer name
  variants, and `expert` is explicitly opt-in.
- **Rate-limit failover uses the authenticated plugin client.** Aborting a
  limited child goes through `client.session.abort`, not a bare `fetch`, so an
  `opencode serve` protected by `OPENCODE_SERVER_USERNAME/PASSWORD` no longer
  answers 401 and leaves the child running. A failed abort holds the claim for
  the reaper to retry instead of releasing the slot while the session lives.
- **A limit on a pooled child with no local claim is identified and handled.**
  The failover path reads the session's `parentID` and user message to recognise
  a pooled variant (`implement-1`, `explore-2`, `context-N`), cools that slot,
  and aborts the child. Root, non-pooled, and unidentifiable sessions are left
  alone.

### Fixed

- **A limited or hung session no longer survives its slot.** The rate-limit path
  aborts it immediately, including the transient-outage path in
  `message.updated`, and a failed abort no longer frees the slot.
- **`pool_status` says a cooling slot is unavailable.** A cooling slot is marked
  `UNAVAILABLE (COOLING …)`, and the summary reads `unavailable/cooling: …`.
- **A `done` popup is raised once per idle period, and an `error` suppresses the
  `done` that follows it in the same turn.** The per-session completion marker
  is cleared when the session goes busy again or is deleted.

### Documented

- README documents `/image`, `/image-in-cb`, `imagePaste`, the `latest` dist-tag
  for 1.0.0, and the ordered two-pass fill. `OPERATIONS.md`, `presets/README.md`
  and the preset comments describe the same routing rule.

## [0.11.0] — the old sessions and the old event rows are swept away on their own, and a pool edit takes effect without a restart

### Added

- **A pool edit is picked up live, and a model the provider has withdrawn no
  longer takes its slot down with it.** The slot table used to be read once per
  process, so editing `pool.txt`, `pool.json` or the bundled preset did nothing
  until a restart — and a slot whose model id had been retired failed every
  spawn routed to it. The plugin now watches the three file sources (`watchMs`,
  default 1s; `watchDebounceMs`, default 250ms; both configurable, `watchMs: 0`
  disables). When the resolved table actually changes it reassigns `s.slots`,
  re-binds the variant agents and provider whitelists from the same config
  object, and validates every slot with one real request — cooling or not. A
  provider answering "Model not found" is now a first-class outcome:
  `pool_recheck` benches that model for the quota cap (`model-missing`) so
  routing stops choosing it, and names it in the report. Given `models`,
  `pool_recheck` validates those even when they are not cooling; omitting
  `models` keeps the old, cheap "probe what is cooling" contract. The watcher is
  closed in `dispose`, so a torn-down plugin stops polling.

### Fixed

- **The bundled preset and the built-in fallback no longer name a withdrawn
  model.** `opencode-go/minimax-m3.1-flash-free` is `deprecated` on models.dev
  and is hidden from `opencode models`; it is replaced by
  `opencode-go/beam-free`, which is active, free and in a different model family.
  `tests/models-snapshot.json` was refreshed for the new slot.

- **A build no longer unloads the pool from a process that starts during it.**
  `npm run build` deleted `dist/` before rebuilding, so an opencode process that
  imported `file://…/dist/index.js` in that window failed to load LaCode at all
  and ran every `task` spawn on the caller's own model — `explore` appeared to
  ignore the pool. Each entry is now staged and renamed into place, and stale
  files are removed only after the live ones are in place.

- **A task spawn with no `subagent_type` is reported instead of silently
  bypassing the pool.** opencode runs the default subagent, which carries no
  pool model, so it inherits the caller's model; the hook cannot route it after
  the fact, but it now logs a warning naming the fix (`subagent_type: "explore"`
  or `"implement"`). An `@explore` mention or a direct session prompt has the
  same limitation: the plugin API exposes the model read-only, so it cannot be
  re-routed there either.

- **A provider limit the pool did not recognise left the task hanging until the
  watchdog found it.** opencode reports a limit in two shapes: an `action` block
  naming the provider and a reason, or — for every provider whose error body
  opencode does not know — a retry status carrying nothing but the provider's
  own words. The pool only read the first shape, and only when the reason
  happened to be one of its own, so a limit that said "limit reached" was not a
  limit to it: nothing was cooled, the session kept retrying the refused model,
  and the task waited out the watchdog's minutes before anything killed it.
  Worse, the retry went back to the same slot, because nothing had been put on
  cooldown for the pool to route around.

  The limit vocabulary now reads the provider's own phrasing — "limit reached",
  "daily limit reached", "usage limit exceeded" — and a retry status is read for
  its message as well as for its reason. The context family is deliberately
  excluded: "context limit reached" is a prompt that is too long, not a
  provider that has run out of allowance, and benching a model for it would take
  a healthy provider out of rotation over the user's own prompt.

  A limit that names its provider still benches the whole provider. A limit that
  does not name a provider cools only the model the session was running on — the
  one the refusal is evidence about — and either way the stalled session is
  aborted at once, so the caller retries onto a slot that answers instead of
  waiting for the watchdog.

- **A transient outage no longer benches a model as if it had run out of
  allowance.** "Endpoint is unavailable" is a provider that is briefly down, not
  one that has spent its quota: it lifts on its own. Reported in a retry
  status, it took the quota path — fifteen minutes off the rotation, filed
  under "rate-limited" — and it counted as a strike, so the next real limit on
  that model started at strike two and got a thirty-minute window. An outage now
  takes the flat one-minute window the assistant-error path has always given
  it, and it is never counted as a strike: the model is benched, the session is
  still killed, and the quota window that follows starts where it should.

- **Two processes could raise the same notification.** A notification is claimed
  with an exclusive create, so only the process that wins the claim raises it,
  and a claim older than its window may be taken over so a holder that died
  mid-popup cannot silence every later one. The takeover deleted the stale claim
  and then created its own — but the delete was unconditional and never
  re-checked that the file it removed was still the stale claim it had judged a
  moment earlier. Two processes that both saw the same stale claim both reached
  the takeover: the first replaced it with a fresh claim, the second deleted
  that fresh claim and made its own, and both returned "won", so both notified.
  The takeover is now a compare-and-swap: an exclusive takeover lock, an
  immediate refusal for whoever did not get it, and a re-read of the claim
  inside the lock, so the loser leaves a live holder's fresh claim untouched.
  The staleness rule itself is unchanged — a fresh claim is never stolen and a
  stale one is still reclaimed.

- **A `busy` session counted as you answering a prompt.** The five-second floor
  before a notification is raised exists so it does not land while you are
  already at the keyboard, and it is meant to be reset by real interaction.
  `session.status: busy` was counted as that interaction — but `busy` is raised
  whenever the session starts working, including when opencode resumes on its
  own, so the floor was refreshed without you touching anything and the popup
  you were owed could be suppressed. The signal is now a `message.updated` with
  the user's own role on it, plus the reply events for permissions and
  questions; `busy` no longer counts.

- **A tunnel unit could be installed with a preflight it cannot run.** The unit
  writer put `ExecStartPre=<preflight>` in unconditionally, so on a host where
  the preflight was never installed systemd failed the unit and the tunnel never
  came up — and the up-to-date check kept the broken unit because it demanded
  the line. The line is now written only when the preflight is installed, which
  degrades to "no preflight" rather than "no tunnel", and an already-broken unit
  is repaired on the next run. The up-to-date check no longer requires the line.

- **A strike for an unavailable provider is filed where it belongs.** An outage
  reported through the strike path could still be counted as a quota strike and
  handed the long window, because only one of the two call sites delegated to
  the outage handler. Both now do, and a strike never counts an outage. A limit
  that names a provider is also no longer overridden by the model the session
  happened to be running on.

- **Two acceptance criteria were corrected to match the shipped behaviour.**
  US-6 criterion 4 stated the "a full slot is not the next one" rule without its
  exception, so it contradicted the overflow path; it now says a full slot is
  next only when no other slot is available and under its ceiling. US-19
  criterion 3 stated a standing rule as if the product injected it, when it now
  lives in the repo-level `AGENTS.md`.

### Added

- **The limit vocabulary is read from one place.** `pool.limitReason()` names
  the limit a text reports, and the pool, the prober and the fail-over path all
  take the reason from it, so a log line and a cooldown file never spell the
  same fault two ways.

- **US-31 — a limit that hangs is killed, and the retry lands on a slot that
  answers.** The contract is written down as a user story with acceptance
  criteria in `docs/USER-STORIES.md`, and every criterion has a test in
  `tests/stories/`.

- **Two retention sweeps take the old rows away before they become the whole
  database.** `scripts/retire-old-sessions.mjs` archives then removes sessions
  past a window (30 days, 24 hours of grace) and
  `scripts/prune-old-events.mjs` deletes old transcript rows from `event`
  (7 days, 1 hour of grace), in chunks, ordering by id — the id carries the
  timestamp, so the primary-key index turns "older than" into a range scan
  instead of a full table walk. Both refuse to touch a row that something still
  depends on: a session an `event_sequence` cursor owns, a session bound to a
  workspace, and anything inside the grace window. Neither ever removes or
  resets a cursor. A session is written to a JSON archive before it is deleted,
  and the archive is the recovery path if the window was wrong.

  Both run by hand with `--dry-run`, support `--limit`, and the event prune also
  takes `--vacuum`; a window larger than the id's own era is clamped, so a
  mistyped number cannot be read as "delete everything". Each ships a systemd
  service and timer (daily; `Persistent=true`, with a randomized delay on the
  event prune so it does not run inside the session sweep's write window) and
  appends one JSONL line per real run to a log under the state directory.

- **US-32 and US-33 document the sweeps, and the coverage guard reads the root
  suites.** Both have acceptance criteria in `docs/USER-STORIES.md` and story
  markers on their tests. The guard now scans the root-level `tests/*-test.mjs`
  suites as well as `tests/stories/`, so a story whose tests legitimately live
  outside the story directory is counted instead of reported uncovered.

- **Every acceptance criterion that could not be falsified now has a test that
  fails when the behaviour regresses.** The audit found criteria whose tests
  would have passed for the opposite behaviour: the least-loaded slot under a
  full cooldown, a ceiling turn being skipped rather than consumed, a full slot
  left unmarked, a macOS prompt carrying no buttons, a question carrying none,
  a missing sound player costing only the sound, the bus path coming from the
  local user rather than the remote, the sound playing where the notice is
  rendered and never on the headless host, the self-update CLI, its argv and its
  state file, cost control with no price information, the cartographer carrying
  no model of its own, the map being reported rather than edited, an OmniRoute
  gateway leaving a user's pool alone, and the notification doc leading with the
  shipped path. Each new test was shown to fail by breaking the behaviour it
  covers.

## [0.10.0] — a notification waits for you instead of timing out, and a permission can be answered from the popup

### Added

- **A permission prompt can be answered from the notification itself.** The
  plugin reads the permission request id off opencode's `permission.asked`
  event and puts it in the helper's environment (`LACODE_REQUEST_ID`), so the
  notification carries three buttons: **Allow once**, **Always allow** and
  **Deny**. Their names are opencode's own reply values — `once`, `always` and
  `reject` ("reject" is the server's word for deny) — so a click is already a
  valid answer and nothing has to be translated on the way.

  The answer travels back over the same path the notification came. The desktop
  end is an ssh forced command, so its stdout comes back down the ssh
  connection and the plugin reads the chosen button's name off the helper's
  stdout — no new key, no listener, no HTTP server. The hop was one-way until
  now, and what made it two-way was a channel that was already there: the
  forced command's stdout is carried to whoever opened the connection, so the
  answer rides home on the connection that is already open. The plugin then
  answers the permission through opencode's own API, and a permission that was
  already answered in the terminal is recognised rather than reported as a
  failure.

  The wire payload is six newline-delimited fields on both wires —
  `title\nmessage\nurgency\nicon\nsound\nrequestID`, the request id last — and a
  payload with fewer than six fields carries no request id, so an older sender
  still works.

  Two limits, stated plainly. The scope is **permissions only**: a question is
  not answerable this way, because opencode's v1 SDK client — the one this
  plugin has — has no question API at all, and the v2 routes need a bound TCP
  socket that the default opencode TUI does not have. And the buttons are
  **Linux only**: `osascript` and `terminal-notifier` have no action support,
  so a macOS desktop still gets a plain notice, and the answer there still has
  to be given in the terminal.

### Changed

- **A desktop notification now waits for you instead of timing out on its own.**
  `notify-send` is called with `--expire-time=0` — the freedesktop "never
  expire" timeout — at all three call sites: `sendLocal` in
  `src/tunnel/index.ts`, the tunnel's forced command
  (`bin/oc-notify-receiver`), and `send_notify` in `bin/oc`. Without it the
  desktop daemon's own timer dismissed the popup by itself: measured on KDE
  Plasma 6.7.4, a normal-urgency notification is closed with reason 1
  ("expired") after about five seconds, so a notice the user had not acted on
  within that window was simply gone — the difference between a notice you can
  still act on and one you missed. A notification now stays on the desktop
  until you close it.

  Nothing else about it changed: the `--urgency` values are untouched (a
  question or a permission prompt is deliberately not `critical`, so it does
  not escalate to a modal on most desktops), and the whitelists and the
  cooldown behaviour are exactly as they were.

### Documented

- **The npm publish notice does not say which dist-tag a release lands on.** npm
  12 prints "Publishing to https://registry.npmjs.org/ with tag latest" for every
  publish, including one whose `publishConfig.tag` sends it to `beta`: the
  message reports the CLI's default, not the resolved tag. 0.9.0 was published
  that way and landed on `beta`, with `latest` still at 0.4.2. The registry is
  the authority, not the notice — after publishing, read
  `npm view @lawaty/lacode dist-tags` before assuming anything about where the
  release went.

## [0.9.0] — the cartographer keeps an active backlog, and the model stops naming slot variants

### Added

- **The cartographer keeps an active backlog, and the plugin enforces its
  window.** `.opencode/context/active.md` is a sixth file in the map directory:
  the work in flight, grouped by the ISO week each task was opened in. A task
  that is not marked `[x]` is open, and an open task is never removed however
  old it is; a task that is finished and dated is kept for a week after it was
  finished and is then dropped. The file is therefore a rolling window rather
  than a history — the question it answers is "what is open, and what just
  closed", not "what has ever been done". A backlog that only grows is a
  backlog nobody reads.

  The window is applied by `src/lib/active-backlog.ts` and by the plugin, not
  by the cartographer's prompt. Deciding when a task has aged out is
  arithmetic, and arithmetic belongs where a test can pin the boundary: a rule
  a model applies is a rule the model applies when it feels like it — one run
  prunes and the next does not, and nothing anywhere reports the difference,
  so the failure is silent and the backlog just grows. The plugin normalizes
  the file on every edit of it and once when the session starts, so a hand
  edit is grouped and pruned whether the cartographer ran or not, and the file
  is rewritten only when its canonical form differs from what is on disk, so
  the write cannot loop. The boundary is strict: a task finished exactly seven
  days ago is still that week's news, and is kept.

### Fixed

- **A slot variant is no longer in the agent list the model is shown, so the model
  stops naming slots by hand.** opencode builds the system prompt's "Available
  agent types" block by filtering the agent registry on `mode !== "primary"` and on
  the caller's task permission. It never reads `hidden`: that flag is honoured only
  by the TUI, the @-mention pickers, the "agent not found" message and default-agent
  resolution. Every pooled variant was therefore listed to the model under its own
  name — "explore-1: Hidden pool variant explore-1" — and a model that can see
  twelve concrete slot names reaches for them, so the root agent kept spawning
  `explore-1` and `implement-4` instead of the bare base, and the pool refused
  every one. The refusal was right and the leak that provoked it was not: naming a
  variant is how a caller would pick the provider and skip the rotation and the
  slot's ceiling, so it cannot be allowed to succeed. The variants now carry
  `mode: "primary"`, the one field that filter respects, which takes them out of
  the agent list while leaving them spawnable by name — the task tool resolves an
  agent by name and never reads its mode — and out of the TUI, where `hidden`
  already kept them. The bare bases are untouched and stay in the list, so the
  model has nothing but the bases to choose from.

- **A refusal no longer names the variant it refused, and the instructions no
  longer list the names they forbid.** The refusal was the strongest remaining
  channel. It is the tool result the model reads at the exact moment it is
  choosing what to spawn next, and it used to repeat the name that had just been
  denied — so the denial was the thing that taught the name, and the model copied
  it back. It now names the base instead, which is what the model should type.
  The same reasoning applies to the rules themselves: "never name a `-N` variant
  (`explore-1`..`explore-4`, `implement-1`..)" put eight concrete agent names in
  front of the model in the sentence that told it what to spawn. A rule that
  lists the names it forbids teaches the names; the rule now states the rule
  without an example, in the shipped agent prompts, the project prompts and the
  global delegation rules.

- **The cartographer no longer leaves empty sessions in the session list.** The
  session was created before the run started, and only the turn's own success
  and failure paths retired it. Anything that threw in between — a slot that
  could not be picked, a claim that could not be written, a prompt that failed
  before it returned — stranded a session with no messages in it: an entry in
  the user's list that opens as nothing at all. Retirement now covers the whole
  gap between the create and the prompt, and the delete is *verified* rather
  than assumed — it is read back afterwards, retried once, and a failure is
  logged instead of swallowed. (Archiving is not a way out: opencode's list is
  served from the session rows themselves, so a session with `time_archived` set
  is still listed. Only a delete removes an entry.)
- **A finished cartographer run retires its session and keeps the transcript**
  was already true, and stays true: the transcript is written first and the
  session deleted second, because the transcript is the only record of what the
  run did. The plugin's own last 20 runs are kept in full.

### Changed

- **The bundled default pool no longer ships a model its provider has withdrawn.**
  `presets/free-tier.json` named `opencode/space-bunny-free` as its first slot at
  weight 3 — the slot that took the most turns. The opencode provider withdrew that
  model, and because it was the default, every new session then died at step 0 with
  `ProviderModelNotFoundError: Model not found: opencode/space-bunny-free`. Nothing
  in the package could tell: the pool warns about a slot that is missing from the
  config, not about a slot whose model the provider no longer serves, and the root
  agent's own model lives in the user's config rather than here.

- **`scripts/retire-cartographer-sessions.mjs` clears the sessions the feature
  did not reach.** Retirement landed after 250 runs had already piled up across
  the machine's projects, and those were never cleaned. The tool talks to the
  opencode server over its HTTP API — the same interface the plugin uses — and
  writes a compact record of each retired session to
  `~/.local/share/opencode/lacode/cartographer-archive/` before deleting it, so
  nothing is lost. `--dry-run` shows what it would do.

## [0.8.0] — cooldowns are probed instead of trusted, and the instructions agent can read the map

### Added

- **Benched models are now checked by using them.** A model that rate-limits or runs
  out of quota is benched until its window ends, and that window is computed
  backoff rather than a promise from the provider — a quota-shaped one reaches six
  hours, long enough for a provider that recovered, or whose quota was reset by hand
  in its own console, to stay excluded while every delegated spawn queues behind the
  survivors. `pool_recheck` asks instead of guessing: one real request on that exact
  model, with a one-word prompt and its own system string so the check costs
  handfuls of tokens rather than shipping a subagent's instructions. A model that
  answers is re-admitted at once — no restart, no reload, because `readLimits`
  rebuilds the cooldown state from disk on every routing decision — and one that is
  still limited keeps exactly the window it had. `src/lib/probe.ts` owns the probe;
  it runs every fifteen minutes while anything is cooling (`probeMs`, `0` disables)
  and on demand through the tool, one model at a time, silent when nothing changed
  and reported as a toast plus a log line when something did.

  Three rules keep a health check from becoming the thing it is checking for. A
  probe's own failure is never counted as a strike, or repeated checks would drive
  the window to the six-hour cap and no probe could ever pass; the only window it
  may change is one the provider itself stated, which is the provider correcting a
  guess. A probe's 429 never benches a whole provider — one request is evidence
  about one request. And a probe is a root session like any other, so it is marked
  in the shared pool state to keep the cartographer's idle trigger from starting a
  context run on its way past.

### Changed

- **A finished cartographer run leaves the session list.** opencode's list shows
  root sessions, and the cartographer was created with no `parentID` — so every
  automatic run landed in the user's main list and buried real work (112 of them
  on one machine). Nesting it under the triggering session is unsafe:
  `pool.bindChild` adopts a fresh child into any claim the parent holds without a
  target, which is exactly what a root has while its own explore tasks are in
  flight, and the reaper would abort the cartographer as though it were the hung
  task. Archiving is unavailable in 1.18.34 — no archive method, and `session.list`
  takes only `directory`. So the run now exports its transcript to
  `~/.local/share/opencode/lacode/cartographer/` (last 20 kept, override with
  `LACODE_TRANSCRIPT_DIR`) and deletes the session, on the failure path as well as
  the success path, since a retrying cartographer is what fills a list fastest.
  Its notifications were already suppressed.

- **A slot's concurrency ceiling is now twice its weight.** Weight still sets how
  many turns a slot takes per weighted round-robin rotation, but the ceiling is
  `2 × weight`, so one full rotation fills only half the pool and the run is walked
  twice before every slot is full. `pool_status` prints the ceiling as `load=n/2w`,
  and a weight-3 slot may now hold 6 concurrent sessions.

- **The `instructions` agent can read the context map.** Its `read` grant was
  scoped to `AGENTS.md` alone, so an `/agent-instructions` directive was applied
  without sight of what the project has already settled — the agent could restate
  a fact `conventions.md` records, or contradict one it had never read. The map is
  now readable through both path spellings (`.opencode/context/**` and
  `*/.opencode/context/**`), declared after the broad deny so the grant is not
  inert. The **write** grant is unchanged and still reaches `AGENTS.md` only: the
  map stays read-only to this agent, `context` remains its only writer, and the
  writer guard — which reads `edit` alone — needs no new exemption.

### Fixed

- **The pool no longer grows without bound.** The per-session `activity` and
  `children` maps were written on every message event and every `session.created`
  and never pruned, so a long-running server accumulated an entry per session for
  the life of the process. Both are now swept by the reaper and on every spawn, and
  the notifier's per-session bookkeeping (`active` / `titles`) is capped at 500.

- **The routing log no longer prints a slot variant's name.** It read
  `routed explore -> explore-2`, which is read by the very agent being routed and
  hands it a valid-looking agent name in the exact place it decides what to spawn.
  The refusals that followed were the model copying those names back —
  `implement-4` 23 times, `implement-2` 20, `explore-2` 12, roughly one per routed
  spawn. The line now names the slot and the model, which is the same diagnostic
  value with nothing for the model to echo. The refusal itself is unchanged.

- **The notification helper spawn is bounded.** Question, permission and error
  outcomes bypass the notification cooldown on purpose — a session blocked on a
  prompt the user was never told about is the silent stall this plugin exists to
  prevent — so a failure storm could start one detached helper per event, each
  `bin/oc-notify` → `bin/oc` → an ssh attempt, with nothing reaping them. The
  bound is on the transport, not on the decision: at most 4 helpers in flight,
  and one that has not answered in 30s is killed. Which notifications fire is
  unchanged.

- **A provider-stated reset can no longer bench a model for days.** A stated
  window ("Resets in 35min") is still trusted over the computed backoff, but the
  parse was unbounded, so one malformed upstream number removed a slot from
  rotation indefinitely: an `account_rate_limit` carrying `retry in 329917s`
  (~3.8 days) cooled a model for **91.6 hours**, long past the window it was
  waiting for, and every delegated spawn queued behind the survivors. A stated
  window is now discarded past `STATED_COOLDOWN_MAX_MS` (6h, the quota cap) so
  the caller falls back to the ordinary strike backoff instead of trusting a
  number it cannot believe. A limit already on disk is unaffected — delete its
  `limit.<model>.json` to re-admit the model now.

- **`"Resets in 2hr 17min"` is no longer read as 2h00.** The unit alternations
  were ordered `h|hr|hour`, so `2hr 17min` matched the bare `h`, left `r 17min`
  unparsed and silently dropped the minutes — a window too *short* by exactly the
  part it discarded, despite the docstring claiming that spelling was handled.
  Alternations are now longest-first (`hour|hr|h`, `minute|min|m`, `second|sec|s`).

- **The OmniRoute sticky-assignment table is bounded.** It is keyed by session and
  only a *failure* deleted an entry, so it grew with every session the process ever
  served rather than with the sessions in flight. It is now capped at 500,
  evicting oldest-first, and a `select()` that returns an existing assignment
  re-inserts it — previously a long-running session kept its original position and
  was evicted as "oldest" while still actively in use.

- **A pinned agent whose model is cooling now says so.** `basic` and `expert`
  hard-code a model and are not pooled, so a spawn of either falls through routing
  with nothing logged: when that provider was benched the escalation agent simply
  read as "cancelled". The pool now warns once, naming the model, the reason and
  the fact that only `explore`/`implement`/`context` can fail over.

- **The shared state directory now cleans itself without needing traffic.** Dead
  claims files and lapsed cooldowns were reclaimed only as a side effect of
  `snapshot()`, which runs when something spawns — so an idle machine, or one
  whose process was killed before its next spawn, carried a dead process's claims
  file and every lapsed cooldown indefinitely, and those files are read on every
  routing decision. `sweepStateDir` applies the same policy on an hourly clock,
  and once at startup so the previous run's debris goes immediately. It never
  touches this process's own claims file, `cursor.json`, a running cooldown, or a
  lapsed cooldown still inside its strike-decay window (deleting that would reset
  the strike count and restart the backoff at 1).

## [0.7.1] — /agent-instructions creates AGENTS.md on first use

### Changed

- **`/agent-instructions` creates `AGENTS.md` on first use.** The hidden
  `instructions` agent now creates the project's root `AGENTS.md` when it does
  not exist, seeded with the instruction you pass, instead of refusing. Nothing
  is created at startup and no placeholder content is written — the file appears
  only when you run the command, and holds only what you asked for.

## [0.7.0] — standing instructions move to the project AGENTS.md

### Changed

- **Standing instructions moved to the project root `AGENTS.md`.** The
  `/manager-directive` command and the hidden `manager` agent are gone,
  replaced by `/agent-instructions` and the hidden `instructions` agent. The
  `instructions` agent is the only writer of the project's root `AGENTS.md`;
  every other agent is permission-denied on that path. The plugin no longer
  injects a standing instruction — standing rules now live in `AGENTS.md`
  itself. `ensureManagerFile` is gone.

### Removed

- `/manager-directive` command
- `manager` agent
- `src/lib/manager-directive.ts`
- `applyInstructions` / `STANDING_INSTRUCTION` / `CURRENT_STATE_RULE` from
  `src/commands.ts`
- The `ensureManagerFile` call from `src/index.ts`

## [0.6.0] — a client-only /pool command, and README corrections

### Added

- **`/pool <instruction>`** — a client-only command that rewrites this machine's
  pool override, `~/.config/lacode/pool.txt`, from a short instruction. It
  applies the loader's rules (at most 4 distinct slots, weight in (0, 100], line
  order is the rotation), writes the WHOLE file rather than a patch, reports the
  before → after table, and reminds you that nothing hot-reloads.

### Fixed

- README: the count of agent keys deliberately *not* injected was stated as
  three, not the five `docs/CONFIGURATION.md` lists; and the `lacode` CLI section
  was missing `version`, `update`, `receive` and `tunnel setup`.
  `docs/INSTALL.md`'s CLI list gained `version` and `update`. A stale test title
  ("three commands") was corrected to match what it asserts.

## [0.5.0] — a user-only /manager-directive, instant limit failover, and the longcat preset

Released on the npm **`beta`** dist-tag (not `latest`) while the project is
experimental; `latest` remains 0.4.2.

### Added

- **`/manager-directive <text>`** — a client-only command that runs a hidden
  `manager` agent to apply your instruction to `.opencode/context/manager.md`
  (record it, move it between sections, rewrite `## Current`, …). The `manager`
  agent is the only agent permitted to edit that file, its grant is scoped to
  `manager.md` alone, and no other agent can spawn it — the command is the only
  route in. The one-writer guard (`writer-rule.ts` Direction 3) now exempts
  exactly that agent name and still reports every other writer.

### Changed

- **Bundled pool preset** — `opencode-go/step-5-preview-free` and
  `opencode/step-5-preview-free` were retired upstream. Slots 2 and 4 now name
  `longcat-2.5-preview-free` on the same providers (`opencode-go`, `opencode`).
  Update `~/.config/lacode/pool.txt` if you pinned the old ids there.

### Fixed

- **Immediate failover on a usage limit** — when a limit-shaped assistant error or
  a limit-shaped `session.status` retry names the session an in-flight claim is
  running on, the pool aborts that session at once instead of leaving it for the
  ~5-minute hang reaper. The claim is released and the next spawn routes to a slot
  that answers; a limit on an unrelated session never kills a claim.

## [0.4.2] — fix silent claim eviction, unkillable chatty tasks, and gateway 5xx misclassification

### Fixed

- **Heartbeat-aware claim publishing**: `publish()` now filters claims by `(claim.hb ?? claim.t)` instead of `claim.t`, matching how `pruneOwn` and `readSiblings` already judge liveness. A claim past `CLAIM_TTL_MS` with a fresh heartbeat was being written out of its own file, causing every other process to hand the slot out again while the task still held it.
- **Claim ceiling (`MAX_CLAIM_AGE_MS`)**: a claim older than 30 minutes is now condemned regardless of activity. Previously, any message event reset the silence clock, so a task that hung while trickling output could reset it forever and never be killed. The ceiling is checked first; a claim that is both past it and silent is reported as `overran`, not `hung`.
- **Single condemn rule**: `condemnReason()` is now the one place the condemn logic lives. Both `findStuck()` (the reaper) and `pool_status` use it, so a claim the status reports as healthy cannot be one the reaper is about to kill.
- **Gateway 5xx and transient errors take the flat cooldown**: a 502, 503, 504, queue-budget exhaustion, or `TimeoutError` now cools the model flat (~60s, `strikes: 1`, reason `endpoint-unavailable`) instead of falling through unhandled. A real 429 or limit-shaped error still escalates through `recordStrike` unchanged.
- **Reaper log distinguishes `overran` from `hung`**: a ceiling kill logs `overran <variant> on <model> after <age>s; aborted session <id>` with no silence claim; a silence kill keeps the existing `hung` wording.
- **`pool_status` reports `overran` count**: a new line shows how many claims are past the ceiling and would be condemned, matching the reaper's own judgment.

### Documented

- `docs/OMNIROUTE.md`: corrected the `ProviderModelNotFoundError` troubleshooting row — `combo` is registered whether or not the gateway advertises it, so a valid gateway route works there without an allowlist entry.

## [0.4.1] — refuse hand-named slot variants, and ship a changelog

### Added

- `CHANGELOG.md`, reconstructing all 13 published releases from their commits. It
  ships with the package, so an install can read what changed without the repo.

### Changed

- A pool slot variant named by hand (`explore-1`, `implement-2`, …) is now
  **refused** rather than counted. Naming one skipped both the round-robin
  rotation and the slot's ceiling, so six spawns of `explore-1` put six
  concurrent claims on a slot bounded at three. The refusal names the bare base
  to spawn instead, is logged, and escapes the routing catch — swallowed into
  "spawn unchanged" it would have admitted the spawn it forbids.
- Agent prompts dropped the long explanation of why a variant must not be named.
  It is enforced now, and the refusal carries the reason; the prompts keep only
  the bare-base rule and what to do on refusal. 1,012 characters removed across
  the `build`, `plan` and `explore` prompts.

### Documented

- `isAvailable` and `pickSlot` now say, in place, that the pool is deliberately
  fail-open in two places: a model absent from the catalog is not treated as
  unavailable, and when every slot is cooling they are re-admitted rather than
  the work refused. Both were previously only discoverable by reading the code.

## [0.4.0] — order-first weighted round-robin, and a reaper that can kill

### Changed

- **Slot selection is now order-first weighted round-robin.** Weight was both
  the priority and the ceiling, so the heaviest slot was re-prioritised on every
  spawn and refilled the moment a claim completed, while the others sat idle.
  Selection walks the slot list in order, each slot taking as many turns as its
  weight says, from a cursor persisted in the pool directory so the rotation is
  shared by every opencode process rather than restarting in each one. Weights
  `[3,2,1,1]` now produce the run `1,1,1,2,2,3,4`.
- The concurrency ceiling is unchanged: a slot still holds at most `weight`
  concurrent claims, and overflow still goes to the least-loaded slot.
- `pool_status` previews the next slot without advancing the rotation, so
  looking at the pool no longer shifts every spawn after it.

### Fixed

- **A hung subagent could not be killed.** The reaper detected the wedge, freed
  the claim, and then failed to abort the session — because the claim was
  released *before* the abort, so a failed kill orphaned the session with
  nothing left to retry it. Kills are verified against the response, retried
  three times, and only a confirmed kill releases the claim; a give-up names
  the session to kill by hand.
- A kill reported success for any HTTP response, including the gateway's
  `200` with body `true` for a session that does not exist.
- A claim that never bound to a child session was logged as `Infinitys of
  silence` and cooled the provider, though an unbound claim is no evidence that
  anything hung. It is now released without cooling, and a child created before
  its claim is bound at reap time instead of being lost.
- **A live task lost its slot past the TTL.** Claims now carry a heartbeat
  refreshed by message activity, and abandonment is measured from it. A task
  that ran past the 10-minute TTL previously stopped being counted while it
  kept working, so the slot was handed out again — a ceiling-3 slot ran five.

## [0.3.0] — a sound per notification outcome (US-29)

### Changed

- Notification outcomes are per-notification and sound, rather than one silent
  aggregate.

## [0.2.2] — stop capping gateway traffic at 5s

### Fixed

- `timeoutMs` no longer caps real provider traffic at 5s. It was documented as
  a probe budget only, but it was being applied to live completions too.

## [0.2.1] — OmniRoute registers the provider only

### Changed

- The OmniRoute integration registers the provider and nothing else; it writes
  no pool file and no variants.

## [0.2.0] — OmniRoute as the pool's primary slot

### Added

- OmniRoute, a local OpenAI-compatible gateway, as the pool's primary slot, with
  combo routing, sticky sessions and cooldown on usage limits.

## [0.1.10] — observable self-update outcome

### Changed

- The self-update reports its outcome instead of failing silently.

## [0.1.9] — reclaim update locks orphaned by a dead process

### Fixed

- An update lock left behind by a dead process is reclaimed rather than blocking
  every later update.

## [0.1.7] — self-update, hermetic tests

### Added

- Self-update on restart, and a hermetic test suite that does not read the
  developer's own `~/.config`.

## [0.1.6] — small implement asks, Step 5 Preview pool

### Changed

- Implementation asks are split into smaller units.
- `opencode-go/step-5-preview-free` added to the bundled pool preset.

## [0.1.5] — build/plan may spawn basic and expert

### Changed

- `build` and `plan` may spawn `basic` and `expert`, which are not pooled.

## [0.1.4] — flat pool.txt

### Changed

- The pool's user config is a flat `~/.config/lacode/pool.txt`, one model per
  line with an optional weight.

## [0.1.3] — ship the updated notification/remote docs

### Changed

- Notification and remote-control documentation brought up to date.

## [0.1.1]

### Added

- First published release: pooled subagents over a shared set of models.

[Unreleased]: https://github.com/lawaty/lacode/compare/v3.0.0-beta.6...HEAD
[3.0.0-beta.6]: https://github.com/lawaty/lacode/compare/v3.0.0-beta.5...v3.0.0-beta.6
[3.0.0-beta.5]: https://github.com/lawaty/lacode/compare/v3.0.0-beta.4...v3.0.0-beta.5
[2.8.0-beta.6]: https://github.com/lawaty/lacode/compare/v2.8.0-beta.5...v2.8.0-beta.6
[2.8.0-beta.5]: https://github.com/lawaty/lacode/compare/v2.8.0-beta.4...v2.8.0-beta.5
[2.8.0-beta.4]: https://github.com/lawaty/lacode/compare/v2.8.0-beta.3...v2.8.0-beta.4
[2.8.0-beta.3]: https://github.com/lawaty/lacode/compare/v2.8.0-beta.2...v2.8.0-beta.3
[2.8.0-beta.2]: https://github.com/lawaty/lacode/compare/v2.8.0-beta.1...v2.8.0-beta.2
[2.8.0-beta.1]: https://github.com/lawaty/lacode/compare/v2.8.0-beta.0...v2.8.0-beta.1
[2.8.0-beta.0]: https://github.com/lawaty/lacode/compare/v2.7.0-beta.0...v2.8.0-beta.0
[2.7.0-beta.0]: https://github.com/lawaty/lacode/compare/1372e1f...v2.7.0-beta.0
[2.6.0-beta.1]: https://github.com/lawaty/lacode/compare/v2.6.0-beta.0...v2.6.0-beta.1
[2.6.0-beta.0]: https://github.com/lawaty/lacode/compare/v2.5.0-beta.0...v2.6.0-beta.0
[2.5.0-beta.0]: https://github.com/lawaty/lacode/compare/v2.4.0-beta.2...v2.5.0-beta.0
[2.4.0-beta.2]: https://github.com/lawaty/lacode/compare/v2.4.0-beta.1...v2.4.0-beta.2
[2.4.0-beta.1]: https://github.com/lawaty/lacode/compare/v2.3.1...v2.4.0-beta.1
[2.3.1]: https://github.com/lawaty/lacode/compare/v2.3.0...v2.3.1
[2.3.0]: https://github.com/lawaty/lacode/releases/tag/v2.3.0
[2.3.0-beta.8]: https://github.com/lawaty/lacode/releases/tag/v2.3.0-beta.8
[2.3.0-beta.7]: https://github.com/lawaty/lacode/releases/tag/v2.3.0-beta.7
[2.3.0-beta.6]: https://github.com/lawaty/lacode/releases/tag/v2.3.0-beta.6
[2.3.0-beta.5]: https://github.com/lawaty/lacode/releases/tag/v2.3.0-beta.5
[2.3.0-beta.4]: https://github.com/lawaty/lacode/releases/tag/v2.3.0-beta.4
[2.3.0-beta.3]: https://github.com/lawaty/lacode/compare/v2.3.0-beta.2...v2.3.0-beta.3
[2.3.0-beta.2]: https://github.com/lawaty/lacode/compare/v2.3.0-beta.1...v2.3.0-beta.2
[2.3.0-beta.1]: https://github.com/lawaty/lacode/compare/v2.3.0-beta.0...v2.3.0-beta.1
[2.3.0-beta.0]: https://github.com/lawaty/lacode/releases/tag/v2.3.0-beta.0
[2.2.0-beta.0]: https://github.com/lawaty/lacode/releases/tag/v2.2.0-beta.0
[2.1.0-beta.0]: https://github.com/lawaty/lacode/compare/v2.0.0-beta.0...v2.1.0-beta.0
[2.0.0-beta.0]: https://github.com/lawaty/lacode/compare/v1.3.1...v2.0.0-beta.0
[1.3.1]: https://github.com/lawaty/lacode/releases/tag/v1.3.1
[1.3.0-beta.9]: https://github.com/lawaty/lacode/releases/tag/v1.3.0-beta.9
[1.3.0-beta.8]: https://github.com/lawaty/lacode/releases/tag/v1.3.0-beta.8
[1.3.0-beta.7]: https://github.com/lawaty/lacode/releases/tag/v1.3.0-beta.7
[1.3.0-beta.6]: https://github.com/lawaty/lacode/releases/tag/v1.3.0-beta.6
[1.3.0-beta.5]: https://github.com/lawaty/lacode/releases/tag/v1.3.0-beta.5
[1.3.0-beta.4]: https://github.com/lawaty/lacode/releases/tag/v1.3.0-beta.4
[1.3.0-beta.3]: https://github.com/lawaty/lacode/releases/tag/v1.3.0-beta.3
[1.3.0-beta.2]: https://github.com/lawaty/lacode/releases/tag/v1.3.0-beta.2
[1.3.0-beta.1]: https://github.com/lawaty/lacode/releases/tag/v1.3.0-beta.1
[1.3.0-beta.0]: https://github.com/lawaty/lacode/releases/tag/v1.3.0-beta.0
[1.2.0]: https://github.com/lawaty/lacode/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/lawaty/lacode/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/lawaty/lacode/compare/v0.11.0...v1.0.0
[0.11.0]: https://github.com/lawaty/lacode/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/lawaty/lacode/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/lawaty/lacode/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/lawaty/lacode/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/lawaty/lacode/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/lawaty/lacode/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/lawaty/lacode/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/lawaty/lacode/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/lawaty/lacode/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/lawaty/lacode/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/lawaty/lacode/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/lawaty/lacode/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/lawaty/lacode/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/lawaty/lacode/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/lawaty/lacode/compare/v0.1.10...v0.2.0
[0.1.10]: https://github.com/lawaty/lacode/compare/v0.1.9...v0.1.10
[0.1.9]: https://github.com/lawaty/lacode/compare/v0.1.7...v0.1.9
[0.1.7]: https://github.com/lawaty/lacode/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/lawaty/lacode/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/lawaty/lacode/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/lawaty/lacode/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/lawaty/lacode/compare/v0.1.1...v0.1.3
[0.1.1]: https://github.com/lawaty/lacode/releases/tag/v0.1.1