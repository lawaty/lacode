# Decisions

The primary decision log is **`README.md`** (design) and **`OPERATIONS.md`**
(runbook) — pool slots, the shared model pool, hang-not-fail semantics,
per-process claim files, and the map being derived/unsynced are all recorded
there. `docs/USER-STORIES.md` records the user-facing contracts.
**Source code wins** over any of them and over this map.

- **The repo was a personal config and became a published package.**
  `@lawaty/lacode` is both, split across **two trees** (architecture.md): this
  repo is the npm tarball, the author's config beside it at `~/.config/opencode`
  is not in git and not published. That duality is why root `plugins/*.ts` shims
  exist (working tree) alongside `src/index.ts` (published).
- **`src/index.ts` is the only module that exports a `Plugin`.**
  opencode loads every export of every auto-loaded plugin file and uses the
  return value as that file's hooks object, so a stray export returning
  `undefined` poisons the shared hook registry and stops the process starting.
  Therefore `src/plugins/*.ts` are hook **factories** returning
  `Promise<Hooks>` — a shape the published entry point can call and merge.
  Exporting a `Plugin` from anywhere else breaks the one-plugin contract.
- **Config injection is merge-without-clobber.** A user-defined agent or command
  of the same name is never overwritten, patched, or partially merged; skips are
  counted and logged once rather than warned per-item. Clobbering a user's agent
  would be the one thing a plugin like this must never do silently.
- **The pool accepts any model list, including paid models.** Only structure is
  validated. Nothing in the pool inspects what a model costs — cost is the user's
  decision, and a preset of frontier models is as valid as the bundled free one.
  The bundled preset ships free **on purpose**, not by accident — the payoff is keeping
  mechanical file contents out of the main model's context, which is worth more than the
  token saving. Do not "upgrade" its slots on a coverage/cleverness argument. Substituting
  a priced list stays permitted; see the US-23 advisory below.
- **Instruction text is injected as inline strings, not `{file:…}` references.**
  `{file:...}` reference resolution is undocumented and has no meaning for a
  plugin-supplied path. The local `opencode.jsonc` still uses `{file:…}` for its
  own prompts; only plugin-injected text is inlined.
- **The current-state documentation rule forbids historical narrative**
  ("used to", "previously", migration notes, deprecation prose) in docs and maps,
  and sends past states to `changelog.md`: a map that narrates its own history
  cannot tell a reader what is current from what used to be true. It is carried
  twice so it binds hand-written maps too — once by the cartographer's own prompt
  (`src/agents.ts`) and once as a standing instruction in the project's root
  `AGENTS.md` (contexts.md §7), which is where standing instructions live.
- **A single `enabled: false` plugin option disables all injection** — no pool
  model rewriting, no agent/command injection — and returns hooks
  that do nothing. It short-circuits before any factory runs, so no reaper timer
  is armed and no `~/.config/lacode` directory is created, and it never throws.
  One off switch beats several partial ones.
- **The preset resolution chain is plugin options → `~/.config/lacode/pool.txt`
  → `~/.config/lacode/pool.json` → bundled `presets/free-tier.json` → built-in
  fallback.** Every link failing must still leave routing working, so the
  built-in `FALLBACK_SLOTS` is the last resort; missing/unreadable/broken falls
  through silently with a collected warning rather than throwing into opencode.
  `pool.txt` — one `provider/model-id [weight]` per line — sits above the JSON
  because editing a hand-maintained pool should not require JSON; it is fed
  through the same validator as every other source, so a second rule set was
  never worth having.
- **The per-machine override is rewritten whole, by `/pool`, never patched.**
  Slot numbers in `pool.txt` are line positions, so a partial edit renumbers the
  rotation with nothing reporting an error — the failure is invisible, which is
  the whole argument. The command therefore writes the entire file (creating
  `~/.config/lacode` itself), reports before → after, treats **reset as deleting
  the file** rather than emptying it, and interpolates `MAX_WEIGHT`
  and `USER_MODELS_TXT` from `src/lib/pool.ts` so the rules it
  states are the rules `resolveModels()` enforces. It is told explicitly not to
  touch `presets/free-tier.json`, `pool.json`, `FALLBACK_SLOTS` or
  `tests/models-snapshot.json`: those are the package's shipped three-edit path
  (conventions.md §Naming), this is one machine (contexts.md §1).
- **Pool weight is the per-pass routing knob; the ceiling is the hard cap.** The
  old primary/overflow two-tier system (`TIER_MARGIN`) was replaced by per-slot
  `weight` in `presets/free-tier.json`, and a slot may now also carry a
  `ceiling` (max parallel sessions, flat form `ceil:<n>`) that defaults to the
  weight. Weight is a slot's per-pass budget; `slotCeiling()` returns the
  ceiling. Routing repeats the pass in declaration order (to weight, then toward
  ceiling); overflow goes to the least-loaded usable slot at ceiling. The pool is
  one ordered list: a later slot is the implicit fallback for earlier ones, and
  legacy fallback markers/fields are folded into that list with warnings. — See `src/lib/pool.ts`, `docs/CONFIGURATION.md` (verified 2026-12-05)
- **There is no rotation cursor; live claims are the only state routing consults.**
  A shared position file would be an optimisation that can be lost, and a lost or
  stale position would silently rewind the rotation. Routing instead derives the
  next slot purely from current load: a released claim immediately reopens its
  slot, and there is no stored position to lose or to preview. `pool_status`
  therefore needs no `{ advance: false }` mode — looking at the next slot does
  not move anything. The cross-process files are only `claims.<pid>.json` and
  `limit.<provider>__<model>.json`, both write-only-own.
- **There is no slot cap.** One hidden variant per base per resolved slot is
  declared at startup (`buildAgentSet(slotCount)`), and the watcher declares a
  variant when a reload grows the table. A slot added by a later reload is
  declared but **not routable until opencode restarts**: routing is capped to
  the variants that existed at startup (`injectedSlotCount` in
  `src/plugins/agent-pool.ts`), because opencode's agent registry cannot grow
  at runtime. An unusually large table (over `SLOTS_WARN_AT`, 64) is warned
  about but honoured. — See `src/plugins/agent-pool.ts` `bind()` (verified 2026-12-06)
- **A paid last resort is opt-in and cash-budget-gated.** `paidReserve` is cents per paid slot per rolling hour (default 0 = disabled; `true` = 5¢) and adds up to two weight-2 lastresort slots for the two cheapest paid opencode-go models; it is consulted only when zero free primary or standby is routable (never for capacity overflow), and the rolling cash budget (paidBudgetCents/readPaidSpend) is the gate, not a permission dialog. Variants are always declared (base-paid, base-paid2) and auto-allowed; a budget change takes effect on the next restart. — See `docs/CONFIGURATION.md` §Paid last resort, `src/lib/pool.ts` normalizePaidCents(), `src/agents.ts` `buildAgentSet()` (verified 2026-12-10)
- **Shared quota buckets group slots that spend the same allowance.** A slot may
  declare a `bucket` (JSON) or `b:<name>` (flat format); `slotBucket()` returns
  it, defaulting to the model id. A limit on any member benches every model in
  the bucket, because a sibling would spend the same exhausted window. Without a
  bucket, the model is its own bucket (old behaviour). `recordStrike()` handles
  the group; `pool_status` shows each shared bucket's effective capacity.
- **The slot table hot-reloads from disk.** `watchFile()` polls the sources
  `slotSources()` returns (pool files + preset) and a change runs `reloadSlots()`
  + re-`bind()` against the same config object, then validates every slot via
  `probeModels()`. An edit to a pool file therefore reaches a running process
  without a restart; `watchMs: 0` disables it. The watcher is torn down in
  `dispose`. This is why `ensureSlots()` keeps a read-once cache that only
  `reloadSlots()` can bypass.
- **A model the provider does not serve is benched for the quota cap, not
  retried.** `MODEL_MISSING_REASON` is filed when a probe or limit signal
  reports "Model not found"; it is cooled for `MODEL_MISSING_COOLDOWN_MS`
  (the quota cap) rather than the short outage window, because a withdrawn or
  mistyped id does not reopen on a schedule. A later probe re-admits it. The
  matcher is deliberately textual (a bare 404 can be a missing endpoint).
- **The SSH hop is DATA, never a command — the corrected model.**
  OpenSSH concatenates every argument after the host into ONE command string and
  starts an `authorized_keys` forced command with zero positional parameters,
  receiving it in `$SSH_ORIGINAL_COMMAND`. So a per-field argv sender
  (`title message urgency icon` as four args) arrives flattened and unreadable;
  every field falls back to its default and the popup is blank. The sender must
  emit **one** self-delimiting argument (newline-delimited
  `title\nmessage\nurgency\nicon\nsound\nrequestID`, via `encodePayload()`),
  because newline cannot appear in a field (both senders
  strip control characters; urgency/icon are whitelisted). The receiver parses it
  as **data** with `mapfile` and must never `eval`, `sh -c`, or splice it —
  `$SSH_ORIGINAL_COMMAND` is attacker-controlled input (whatever the remote's user
  typed) and the receiver runs as the desktop user. `restrict` in
  `authorized_keys` is the *only* containment; the receiver re-strips control
  characters and whitelists urgency/icon (both become command-line flags, so
  unvalidated they are an injection risk in their own right). `oc` never builds a
  dbus path from the remote uid — the old script did, and a root host produced
  `/run/user/0/bus`, which does not exist on the desktop.
- **`oc-sync` refreshes the receiver on content difference, not only on
  absence.** Installing `oc-notify-receiver` only when the destination was absent
  meant a receiver left behind by an earlier revision was never refreshed — and
  a stale receiver is precisely the one that mis-parses what the current sender
  emits, so the sender-side fix would never have reached the desktop. The install
  step now compares with `cmp -s` and refreshes whenever the repo copy differs.
  Do not regress this to a presence-only check.
- **The notification tunnel key is dedicated, never the personal key.** The
  private half is copied to every host, so it must not be able to open a shell on
  the desktop. `authorized_keys` carries `restrict` plus `command=` pointing at
  `oc-notify-receiver`. Note the two key-path defaults in the tree:
  `bin/oc*` uses `~/.ssh/oc_notify`; `src/tunnel/`'s `resolveTunnel()` defaults
  to `~/.ssh/lacode_notify` (overridable via `OC_NOTIFY_KEY`). Both exist on
  purpose (personal scripts vs. the portable published module) — do not "unify"
  them without checking which scripts actually run.
- **The tunnel unit no longer installs a preflight it cannot run.** The unit's
  `ExecStartPre` is written only when `oc-tunnel-preflight` is installed; an
  existing broken unit is repaired. This degrades to no preflight rather than no
  tunnel.
- **`oc-sync` passes `ClearAllForwardings=yes` to every ssh/rsync call.** The
  script makes ~12 ssh calls per host; with `RemoteForward` configured, each would
  compete for the tunnel port and print `remote port forwarding failed`. A
  half-claimed listener can also block the one session that actually needs the
  tunnel. The script never needs a forward — the interactive `oc` session makes
  its own connection.
- **The tunnel is a systemd unit, not a `~/.ssh/config` side effect.**
  `RemoteForward` belongs to whichever session connects first and only exists
  while that terminal is open — a long opencode session routinely outlives it.
  `oc-sync` installs `oc-tunnel@<host>.service` (systemd `--user`,
  `Restart=always`, linger) with a per-host port derived stably from the
  hostname, and removes the config lines. The unit uses `-R` as a flag, not
  `-o RemoteForward=...` (ssh splits the `-o` value on whitespace).
- **The remote env marker covers non-interactive contexts.** `OC_LOCAL_USER` and
  `OC_TUNNEL_PORT` are written to `~/.config/opencode/remote.env` because rc
  files only cover interactive shells. The notify plugin invokes `oc-notify` as a
  detached child of an already-running server, where `OC_LOCAL_USER` is unset and
  the old fallback (`id -un`) was root — the hop failed silently. The marker uses
  absolute paths (a quoted tilde creates a literal `~` directory) and is verified
  after writing.
- **The notify plugin delegates delivery to the `lacode` CLI first, and falls
  back to the bash `oc-notify`.** The portable CLI is the helper that carries the
  whole notification — the sound field and the permission action buttons — while
  the bash `oc-notify` execs `bin/oc` with `OC_NOTIFY_ONLY`, which drops the
  sound name and has no button plumbing. So the bash helper is kept only as a
  last resort, never as the default. Neither is a second implementation: the
  return trip (SSH tunnel, dedicated key, forced-command receiver) is already
  written and tested in bash, and a TypeScript re-implementation
  would be a second thing to get wrong. The plugin spawns the helper as a
  detached, unref'd child so a notification can never hold the server open; an
  **actionable** one is the exception, because it waits for a click whose answer
  comes back on the child's stdout. The
  factory's third parameter is a `NotifyDeps` / `deliver` seam added purely for
  testability; the default is unchanged. Helper discovery (`findNotifyHelper`) lives in
  `src/lib/desktop-notify.ts` (shared by session notifications and session-less pool notices).
- **Delivery is verified, not assumed.** `oc-notify` propagates `send_notify`'s
  exit status, and the plugin requires both `code === 0` and empty stderr to call
  a delivery successful. The exit code is primary: the real failure (ssh's
  `Permission denied`) is a bare non-zero exit that the tunnel's `LogLevel=ERROR`
  hides, so matching on stderr text alone once logged a failed delivery as sent.
  The cooldown key is per-outcome so a question and a completion in the same
  window are not deduplicated against each other.
- **Three notification outcomes, not two.** `done`, `question`, and `error` are
  the three things worth interrupting someone for. A question is a request for
  the user, not a failure, so it is normal urgency. The wording is about what the
  reader must do, not what opencode did. A question's own text is included so it
  can be answered from the notification.
- **A parked question suppresses the redundant "finished".** `question.asked`
  tracks the request id (like permissions); `question.replied`, `question.rejected`
  (the runtime's "dismissed" event), or `session.error` clears it. A reply or
  rejection carrying no id clears all outstanding requests of that session.
- **The cooldown exists to stop bursts, not to swallow failures.** A root session
  can idle more than once in quick succession (queued message, retry, abort). The
  5s per-session window absorbs those, but errors bypass it — a session that just
  errored has not been reported.
- **An error notification reports only what the user has not already been told.**
  Rate limits and quota are excluded because the pool owns them — it cools the model
  and the request retries — and aborts are excluded because the user pressed escape.
  `session.error` with no payload is not a failure the plugin can describe, so it
  stays silent too. `isLimitText()` is imported from `src/lib/pool.ts` rather than
  reimplemented, so pool and notify agree on one vocabulary of "rate limit". What
  does notify carries the error's own text: "Failed" alone does not name the failure,
  so `errorDetail()` probes `{data.message}`, `{message}`, `{error}` and finally a
  `"message":"…"` key in the best-effort serialization.
- **A session that never went `busy` is not finished work.** Opening opencode is
  not completing a task. The `session.status` `busy` event is the marker.
- **The cartographer is suppressed by title prefix, not by structure.**
  `context-autoupdate` spawns `context` through the session API with no
  `parentID`, so it is indistinguishable from a root session by structure alone.
  The title prefix `context (auto` is the only reliable signal.
- **`oc` no longer notifies on start or success.** A start notification interrupts
  to say nothing; a success notification duplicates the plugin's. Only a crash
  (non-zero exit) is notified from the wrapper — something the plugin never
  observed.
- **In-process state is shared via a `Symbol.for` global** keyed by id + claim dir
  (+ models source) in `src/lib/pool.ts` `state()`, so the hooks in one process
  use one state object, while tests pass their own `id`/`dir`. No import-order
  dependence.
- **The reaper also sweeps on every pooled spawn**, not only on its 30s timer and
  at startup.
- **The shared state directory is cleaned on its own clock, not by traffic.**
  `readSiblings()` / `readLimits()` already reclaim dead claims and lapsed
  cooldowns, but only as a side effect of `snapshot()`, which runs when something
  spawns — so an idle machine, or one killed before its next spawn, carried a dead
  process's claims file and every lapsed cooldown indefinitely, and those files are
  read on every routing decision. `sweepStateDir()` is that same policy with no
  activity required: `STATE_SWEEP_INTERVAL_MS` (24h), once at startup so the
  previous run's debris goes immediately, and from the reaper. It keeps this
  process's own claims file, and keeps a cooldown that has
  lapsed but is still inside its strike-decay window, because deleting that
  throws the strike count away and restarts the backoff at 1. A `claims.<pid>.json`
  whose pid is gone is reclaimed at once rather than waiting out `DEAD_FILE_MS`,
  which is what made a crashed process look busy.
- **A kill that fails must not free the claim.** The reaper used to release the
  claim whatever the abort returned, so a session it could not kill kept running
  with nothing left tracking it: the key was gone, no later sweep could retry,
  and the slot was handed out while the zombie streamed. The abort result is
  therefore *verified* — HTTP status plus body, because the endpoint answers 200
  for an unknown session id and for an upstream failure alike — and a failed kill
  holds the claim and retries. The retry is bounded (`MAX_ABORT_ATTEMPTS` = 3)
  because the opposite failure, a claim held forever for a session nothing can
  reach, silently costs a slot; the give-up is logged at `error` because that
  one does need a human. The abort carries a 10s deadline for the same reason
  the reaper holds no claim across the call: an unbounded fetch leaves
  `s.reaping` true and disarms the watchdog for the rest of the process.
- **Claim liveness is a heartbeat, and an unbound claim is not evidence of a
  hang.** `Claim.hb` is refreshed by `noteActivity()` on every message and the
  TTL reads `hb ?? t` in `pruneOwn()` and in `readSiblings()`'s sibling filter,
  so a task that keeps working keeps its slot past `CLAIM_TTL_MS`; before that,
  the shared count dropped a still-running task mid-run and oversubscribed the
  slot. `t` is never moved, so the reaper's hang age stays anchored to the spawn.
  A claim whose `session.created` never arrived has no session to abort and says
  nothing about the model, so it is released *without* cooling — and reported as
  "no child session ever bound", since `idleFor()` returns `Infinity` for an
  unbound target and printing that produced "Infinitys of silence".
- **A limit that names an in-flight session aborts it now.** The three-layer
  response left the caller waiting out `STUCK_MIN_AGE_MS` (~5min) for a provider
  that had already said no — opencode keeps retrying a refused model, so the
  claim never comes back on its own. `failOver()` aborts the session the limit
  signal names and releases the claim on a successful abort, so routing fails
  over in seconds. On a failed abort the claim is held for the reaper to retry
  rather than released, because the session is still running and releasing would
  orphan it — the same policy a presumed hang follows. It is scoped to the claim
  that owns the session (`claim.g === sessionID`), because an unrelated
  session's error must never kill someone else's work. A `session.status` retry
  counts as a limit when its reason is `free_tier_limit` **or** matches
  `pool.isLimitText()` — the same matcher as the error path, so a provider with
  its own limit vocabulary is still recognised.
- **The limit's own vocabulary counts, and the context family does not.**
  `pool.isLimitText()` also matches the phrasing a provider uses when opencode
  does not recognise its error body — "limit reached", "daily limit reached",
  "usage limit exceeded" — and a `session.status` retry is read for its
  **message**, not only for `action.reason`, because opencode attaches an
  `action` block only to the two error bodies it knows. The **context family is
  excluded**: "context limit reached" is a prompt that is too long, not a
  provider out of allowance, and benching a model for it would take a healthy
  provider out of rotation over the user's own prompt. The limit's **name** is
  read from one place (`pool.limitReason()`), so a log line and a cooldown file
  never spell the same fault two ways.
- **A context overflow is not a quota, but the model is still cooled.** The
  exclusion above keeps overflow out of `isLimitText()` so it never escalates
  as a quota strike, yet the oversized prompt is evidence about that one model's
  window, so `isContextOverflowText()`/`isRequestTooLargeText()` cools it for
  `CONTEXT_OVERFLOW_COOLDOWN_MS` (10min) under `"context overflow"`, or `BELOW_MIN_CONTEXT_COOLDOWN_MS`
  (6h) when the observed TPM (stated limit or `x-ratelimit-limit-tokens` header) is below `MIN_SLOT_TPM`, and the session is
  aborted so the retry lands on a larger slot (contexts.md §4, §5). The flat
  window keeps a too-long prompt from benching a healthy provider for the quota cap, while the cooldown
  keeps retries from hammering the same undersized slot. — See `src/lib/pool.ts`, `src/plugins/agent-pool.ts` (verified 2026-11-09)
- **A limit that names no provider cools the model, not the provider.**
  opencode reports a provider-wide limit in one shape and an unrecognised
  provider's limit in another, and the second carries no provider at all.
  Cooling every slot on an unnamed provider would bench healthy models on a
  guess; the refusal is evidence about **one** model — the one the session was
  running on — so that is what is cooled, and the stalled session is aborted
  either way, so the retry lands on a slot that answers instead of waiting out
  the reaper's minutes.
- **An outage is not a quota: it is cooled flat and never counted as a strike.**
  "Endpoint is unavailable" — and, on the assistant-error path, a gateway 5xx, a
  queue budget or a request aborted on timeout — is a provider that is briefly
  down, not one that has spent its allowance: it lifts on its own. Such a fault
  gets one short flat window (`UNAVAILABLE_COOLDOWN_MS`, 1min) and **never**
  enters the strike memory, because a strike escalates: the next *real* limit on
  that model would start at strike 2 and take a window twice as long as the
  first, benching a healthy provider for the quota window over a moment's
  outage. The record's `reason` (`UNAVAILABLE_REASON`) is the discriminator, so
  the rule survives the cooldown file crossing process boundaries (contexts.md
  §4). A reason that says quota **wins** over an outage-shaped message —
  "free_tier_limit" is the provider saying it is out of allowance, not that it
  is down. In the retry path the session is still aborted, because opencode is
  looping on a refused model: an outage changes the *window*, not the wait.
- **A refresh benches only scan-confirmed quota/rate limits in place, never as a strike.** `SCAN_KEPT_REASON` ("scan-kept") is filed by `scripts/refresh-pool.mjs` only for `kind: "rate-limited"` rows (stated reset or 15min fallback); `readLimits()` skips it for strike memory (like `UNAVAILABLE_REASON`), so a probe re-admits on the first answer. Scan timeout/network rows are left routable, because a cold-network boot timeout must not become a multi-hour cooldown. — See `src/lib/pool.ts`, `scripts/refresh-pool.mjs` (verified 2026-12-02)
- **Cooldown bookkeeping constants**: claim TTL 10min, sibling claim file dead at
  20min, orphan `.tmp` reaped at 60s, strike counts decay after 30min, catalog
  cached 10min. `coolProvider()` keeps the **later** of an existing cooldown and a
  newly stated reset, so a short reset can never shorten a longer one.
- **A provider-stated reset is bounded, and a window past the bound is discarded,
  not clamped.** A stated window is still trusted over the computed backoff —
  it is the provider saying when it reopens — but it is *text parsed out of an
  error*, so `statedCooldown()` caps every branch at `STATED_COOLDOWN_MAX_MS`
  (the quota cap, 6h) and yields `undefined` beyond it. Unbounded, one malformed
  number removes a model from rotation for days while every delegated spawn
  queues behind the survivors, and clamping would then report "at least 6h" as
  fact. Falling back to the strike backoff is the honest reading.
- **A benched model is re-admitted by asking it, not by a timer that un-benches
  models on a schedule.** The cooldown layer only ever lengthens a wait, and a
  quota-shaped window reaches six hours — long enough for a provider that
  recovered, or whose quota the user reset in its own console, to stay excluded
  while every delegated spawn queues behind the survivors. One real request on
  that exact model, answered, is a fact where the window was an inference, so it
  settles the only question that matters: can this slot be used right now. It
  matters just as much when the answer is "still limited" — then the model really
  is unusable and the pool is short exactly as much as it was. A 15s expiry
  timer now observes cooldown files for natural expiry and announces re-admission
  via cross-process desktop notices (`src/lib/desktop-notify.ts`) so users see
  recovered slots without waiting for the next probe; auth/missing-model windows
  are never auto-announced, and `s.probing` takes precedence.
- **A probe may never become evidence.** Three exclusions, all keyed on the
  session id the probe opened and recorded in the shared state: a 429 or limit
  failure does not record a strike and does not bench the whole provider, and its
  idleness does not trigger the cartographer. Repeated checks that each re-cooled
  the model would drive the window to the six-hour cap until no probe could ever
  pass — the prober guaranteeing the outcome it exists to detect — and letting one
  request's 429 bench every slot on the provider turns a health check into a
  denial of service against the pool running it. A probe is a question, so it
  takes no slot, and the one window it may write from a stated error is one the
  **provider itself stated**: the provider correcting a guess is evidence, the
  pool guessing again is not. The exception is a probe that gets no answer at all
  (timeout or empty reply): it records a `no answer` strike with the generic
  backoff (60s, doubling, 15min cap) and benches the model, because an
  unresponsive model would otherwise be re-selected on every spawn forever.
- **Re-admission deletes the whole cooldown file, not its `until`.** The strike
  count is the pool's memory of how badly a model misbehaved, and a model that
  has demonstrably recovered is not that model anymore — so its next failure
  starts at strike 1 instead of escalating straight back into a long window it has
  already been cleared of. The deletion is also the propagation mechanism:
  `readLimits()` rebuilds the cooldown state from the directory on every routing
  decision, so no running process is restarted or reloaded for a re-admission.
- **Probes run one at a time, against cooling models only, under a racing
  deadline.** Probing a healthy model would spend its quota to learn nothing, and
  four requests at once is how a pool rate-limits itself. The deadline *races* the
  request rather than merely arming an abort, because a limited request does not
  fail — it hangs while opencode exhausts its own retry budget — so awaiting it
  would let runs overlap. 15 minutes is the cadence that affords: each probe is a
  real request on a provider that has already refused work.
- **`splitModel()` splits on the first slash only.** openrouter vendor-prefixed
  ids (e.g. `openrouter/nvidia/nemotron-3-ultra:free`) need this — a plain
  `split("/")` loses the id's tail.
- **A missing pool variant fails open**: if `<base>-<slot>` is absent, the spawn
  is left unchanged and warned about rather than pointed at another model.
- **Pooled variants carry `mode: "primary"` as well as `hidden: true` — each
  flag does one job.** opencode builds the system prompt's "Available agent
  types" block by filtering the registry on `mode !== "primary"` and the
  caller's `task` permission; it never reads `hidden`, which the TUI, the
  @-mention pickers, the "agent not found" message and default-agent resolution
  honour alone. A variant with `mode: "subagent"` is listed to the model under
  its own name ("explore-1: Hidden pool slot 1 for explore"), and a model that can
  see twelve concrete slot names reaches for them: the root agent spawns
  `explore-1` / `implement-4` instead of the base, and the pool coerces every
  one back. The coercion is right (naming a variant is how a caller would
  hand-pick the provider and skip the rotation and the ceiling, see below); the
  leak is not. `mode` is the one field that filter respects,
  and setting it is safe: the task tool resolves an agent by name and never
  reads its mode, and every other place filtering on `mode !== "primary"` also
  filters on `!hidden`, which the variants already are — the same pair opencode
  uses for its own compaction, title and summary agents. The bare bases are
  untouched and stay in the list. `b-variant-gate.test.mjs` models the two
  filters (`listedTo()`) and pins both halves: no variant listed to `build`,
  bases still listed, `hidden` still true.
- **Naming a slot variant is coerced to its base, not refused.** The
  `tool.execute.before` check in `src/plugins/agent-pool.ts` uses
  `pool.manualVariant()` to recognise a `<base>-N` spawn and **rewrites**
  `subagent_type` to `<base>` before routing. Naming a variant is how a caller
  would hand-pick the provider, skipping ordered slot fill *and* the
  slot's weight ceiling; rewriting it means `pickSlot()` still owns slot choice
  and the claim is taken on the slot the pool chose. The coercion happens
  **outside** the routing `try`, because that catch exists to keep a routing
  slip from costing a spawn, and swallowing this into "spawn unchanged" would
  leave the hand-named slot in place. `tests/pool-test.mjs` and
  `b-variant-gate.test.mjs` pin the routed slot, a claim for the base, exactly
  one claim per spawn, and that repeating the same hand-named variant still
  rotates.
- **The assembled system prompt is scrubbed of slot names before a model reads
  it.** `src/lib/prompt-guard.ts` (`scrubSlotNames()`, built from `BASES`)
  replaces every `<base>-<n>` literal with its base — including chained
  suffixes, so a second pass is a no-op — while leaving `explorex`, `task-3`
  and `context-manager` alone. `src/index.ts` wires it as
  `experimental.chat.system.transform` over every system string and logs one
  warning the first time it changes anything, so a stale prompt source is
  reported instead of silently tolerated. The scrub is a backstop: the shipped
  agent prompts (`src/agents.ts`) and the project prompts
  (`.opencode/prompts/*.txt`) still state the rule without an example.
- **Prompt critique is opt-in and touches only the primary, review, and planner agents.**
   `promptCritique: true` (default off) prepends `PROMPT_CRITIQUE_INSTRUCTION`
   to `build`, `plan`, `review`, `basic`, `expert` prompts via `applyPromptCritique()`;
   subagents (explore, implement, context), the hidden `instructions` writer, and
   generated pool variants are deliberately left alone, and `PROMPT_CRITIQUE_MARKER`
   makes the prefix idempotent across repeated config-hook runs. A non-string
   prompt is left alone. — See `src/lib/prompt-critique.ts`
   (verified 2026-12-05)
- **No log line or rule may name a variant.** A rule that lists the names it
  forbids puts concrete agent names in front of the model in the sentence that
  says what to spawn, and a model that sees one copies it. The coercion's warn
  log (`rewrote a hand-named pool slot …`) and the routing log name the
  **base**, the slot index and the model; `b-variant-gate.test.mjs` asserts the
  captured log carries no variant name at all.
- **The bundled default pool must survive one provider withdrawal.** A free
  model can be pulled by its provider without warning, and the plugin cannot
  see it coming: the only startup warning is about a provider missing from the
  user's `opencode.jsonc`, and the catalog gate fails open (workflows.md §3) —
  a model the catalogue has never seen reads as available. A withdrawn default
  therefore fails every new session at step 0 with no plugin-side warning,
  which is why the shipped preset spreads its slots over two providers and
  four model families, with no two slots in one family: a pool where every slot
  is one family is one withdrawal away from being empty. The fix for a
  withdrawal is a one-line edit in `presets/free-tier.json`, not a redesign.
- **`basic` is a read-only planner** that may spawn the pooled tiers; `expert`
  does the same. Both deny every tool except `question` and `task`, and both are
  author-config agents the plugin does not inject. **`expert` is user-opt-in**:
  the shipped prompts say to spawn it only when the user explicitly asks, never
  as an escalation and never as a fallback when a pooled spawn fails. Spawning
  `expert` is additionally gated by an `ask` permission in `build`, `plan`,
  `review` and `ykb` (user approval required), while `basic` stays `allow`;
  `expert` therefore cannot be spawned silently even where the prompt soft rule
  is ignored. — See `src/agents.ts` (verified 2026-12-06)
  **`build` is the default root agent**, read-only by configuration (not
  convention): `read`/`glob`/`grep`/
  `list`/`webfetch`/`websearch` denied, so investigation goes to `@explore` and
  edits to `@implement`. `plan` is a read-only planner with the same delegation.
  There is no deep tier: escalation without a pinned model was dropped rather
  than left to fall back.
- **Every story test is tagged `[US-N]`, and the coverage guard enforces it.**
`tests/stories/coverage.test.mjs` fails if a story in `docs/USER-STORIES.md`
   (51 stories, US-1..US-54) has no test, if a test names a story the doc does
  not define (renumbering drift), or if a story test is untagged. Untagged → the
  suite fails, and with no CI in the tree that is the only signal there is.
  The guard's `scan()` masks comment, string, **template** and **regex**
  bodies, so a `[US-N]` marker can be neither hidden (a commented or quoted
  test) nor *fabricated* (a template/comment body read as live code after a
  regex desynced the scanner) — it distinguishes a regex literal from division
  by the previous-significant-token rule. The guard now also scans the root-level
  `tests/*-test.mjs` suites for tagged tests (US-32, US-33 live there), but an
  untagged root suite is still allowed — the tagging rule applies to story
  suites only. All of them still run under `node --test tests/`.
- **The one-writer rule is enforced by permission, not only by prompt.**
  `build`, `implement` (and its slot variants, via the `{...def}` spread in
  `buildAgentSet()`) carry a blanket `edit` allow
  followed by narrow denies on both map spellings, placed LAST; the cartographer
  carries the inverse grant. `src/lib/writer-rule.ts` checks **both** directions
  and its `winningRule()` replays opencode's evaluation per agent rather than
  grepping for the word `allow`, so a correctly-placed deny is not reported as a
  hole and a second writer is named. Three platform facts, verified by reading
  the opencode binary, make the ordering and the double spelling load-bearing:
  resolution is **last match wins** (`K.flat().findLast(...)` over
  `Object.entries`, no specificity sort — NOT `Wildcard.all`'s longest-by-key, a
  different helper in the same bundle, which has caused confusion once); the
  `write`/`apply_patch` tools fold onto the `edit` key (`["edit","write",
  "apply_patch"]`), so every `write` block is decorative; and paths are matched
  **relative to the worktree**, so a subdirectory worktree matches neither
  spelling and the deny silently stops applying. See conventions.md.
- **The guard reads the `edit` key alone, so a second agent may read the map
  without becoming a second writer.** That is deliberate, not an oversight: the
  only key opencode consults for writing is `edit` (`write`/`apply_patch` fold
  onto it), so `read` grants are invisible to all three directions and widening
  one cannot weaken the rule. The hidden `instructions` agent holds such a grant
  — it reads `.lacode/context/` before rewriting standing instructions and
  still cannot write it (contexts.md §7). Extending the guard to scan `read`
  would be the regression: it would report a correct configuration as a hole.
- **Standing instructions live in the project's root `AGENTS.md`, and nothing
  injects them.** opencode loads `AGENTS.md` into every session natively, so it is
  the one file that can hold rules for every agent and subagent without a
  plugin-side append and without a client-curated `instructions` array. Injecting
  into `instructions` was rejected: it would rewrite or displace a list the user
  curates, and it is invisible to any agent that does not run the config hook.
- **`AGENTS.md` is edited through a command that spawns an agent no agent can
  spawn.** A file no agent may write cannot be changed from inside opencode either,
  so the client needs a route. The sanctioned one is `/agent-instructions <text>`,
  which runs a hidden `instructions` agent as a subtask and applies the instruction
  as written — a real agent turn, not a blind append, so the client reviews the
  result. Three properties carry the guarantee: the **write** grant is **scoped to
  `AGENTS.md` alone** (`edit` is `"*": "deny"` plus the two spellings allowed,
  every other tool denied) and its `read` grant adds `.lacode/context/**` in
  both spellings — the directive is about how work is *done* in the project, and
  the map is the maintained record of what the project *is*, so the agent checks
  it before writing and reports a contradiction rather than resolving one
  silently; **reachability** is closed (no injected agent's `task` block
  names `instructions`, and the agent's own `task` is `"*": "deny"`, so no agent or
  subagent can spawn it), and the writer guard exempts the name — **by name, not by
  grant shape**, so a different agent copying the same permission is still reported.
  The agent creates the file when it is absent, recording the client's instruction as
  its first content. The two names live once in
  `src/lib/agent-instructions.ts`, because `agents.ts` (the grant), `commands.ts` (the
  route) and `writer-rule.ts` (the exemption) must agree and a second literal would
  let the guard and the grant drift apart.
- **A pool slot priced above zero is warned about, never blocked.** The pool
  reports — via `costAdvisory()` against the pinned snapshot, wired to
  `warnOnce` — that paying per token for mechanical work usually costs more than
  it saves, but a paid slot remains an accepted, deliberate override (US-7).
  An unpriceable model is **silent** because the project refuses to guess
  prices, and an absent snapshot (the installed-package case, since `tests/` is
  not shipped) is a no-op. Acceptance and endorsement are different claims
  (US-23). This extends the benchmark harness's price-refusal policy to the
  pool.
- **`docs/BENCHMARKS.md` is hand-written by policy and the benchmark generator
  refuses to write it** — the refusal is up front, before any benchmark runs, so
  a twenty-minute run never ends in a surprise. The sanctioned generated output
  is `docs/BENCHMARKS.generated.md`, which is itself gitignored. Do not "fix"
  the refusal.
- **The benchmark refuses to guess prices and publishes no savings figure.**
  There is no savings constant anywhere in the harness; a model with no price in
  the pinned snapshot is `unknown`, never 0. `tests/models-snapshot.json` holds
  only free models, so no honest offline savings percentage is computable. The
  absence of a savings number is the intended state, not a gap to fill.
- **The published file list is asserted mechanically, not by eye.** A dangling
  `exports` entry is exactly the defect the build exists to remove, so
  `scripts/build.mjs`'s `assertManifestIsBuilt()` walks every `exports`/`bin`
  target and fails when it is missing or still TypeScript — a new subpath cannot
  ship nothing, and `prepack` runs the build so `files` can be `["dist", …]`.
  The benchmark stays out of any automated gate: it needs live credentials nobody
  should hand out, and it exits 0 with a "skipped" line without them.
- **Two global rule channels, deliberately.** `AGENTS.md` holds the context-system
  rules for the cartographer workflow; opencode's `instructions` array holds
  tool-usage rules (Playwright anti-loop) that apply to every agent in every
  project. `rules/context-protocol.md` was deleted because it duplicated
  `AGENTS.md`; a stale second copy of the protocol is worse than no copy.
- **The protocol ships to every host; the map does not.** `bin/oc-sync
  --with-config` pushes `AGENTS.md`, `commands/` and `rules/` alongside `src/`,
  `plugins/` and `.opencode/`, because without them a remote host runs agents that
  never learn `.lacode/context/` exists. `.lacode/context/` stays out of both
  git and the sync set, and is deliberately **not** in `instructions` (that would
  inject all five files into every session and defeat the read-one-file rule).
- **The map's local-only status is enforced, not merely asserted.** `.gitignore`
  carries both `.opencode/context/` and `.lacode/context/` rules, and
  `bin/oc-sync` never pushes either map directory.
- **Credentials sync is strictly allowlist-scoped; a host-only provider is never
  added or overwritten.** Both `bin/oc-sync` and the release `scripts/sync-hosts.mjs` read
  `~/.local/share/opencode/auth.json` (`OC_AUTH_FILE` overrides), and both touch
  only the providers named by `OC_AUTH_PROVIDERS` — there is no built-in default,
  so unset/empty skips credential sync entirely and leaves per-host keys untouched.
  A provider outside that list is never added even when missing on the host, and
  one the host already has outside the list is kept. The payload is JSON
  on the remote process's **stdin**, never argv or a local temp file; a malformed
  payload is rejected before the file is touched, the write is atomic with a
  timestamped backup, and a key is never printed. A missing local store skips
  credentials; an auth-only failure degrades the host to `warn`, because the
  plugin has already landed.
- **The source tree was restructured from a flat layout to a published npm package.**
  `lib/` → `src/lib/`, `plugins/` → `src/plugins/`, `pool-models.json` →
  `presets/free-tier.json`. Root `plugins/*.ts` are now re-export shims over
  `src/plugins/` (and are tracked, not stray). `package.json` gained full npm
  metadata (name `@lawaty/lacode`, exports map, bin, files, scripts).
  `src/tunnel/index.ts` and `bin/lacode` are the portable published transport;
  `docs/` and `LICENSE` joined the tree. The `oc-sync` sync set changed
  accordingly (`lib/` → `src/`, `pool-models.json` → `presets/`).
- **The tarball carries a compiled `dist/`, not the raw `src/`.** Node strips
  TypeScript from 22.18 but explicitly refuses under `node_modules`, so shipping
  the sources made `lacode --help` die with
  `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` on a global install while the
  plugin half kept working inside Bun-run opencode — a package cannot depend on
  its consumer's loader being lenient. `scripts/build.mjs` bundles one file per
  entry point (relative `.ts` specifiers never need rewriting), keeps the peer
  SDK and node builtins external (a second module instance would break plugin
  identity), and fails the build when `exports`/`bin` point at something not
  emitted. `prepack` runs it, so `files` is `["dist", …]`. Both consumption modes
  are intended: `bin/oc-sync` hosts run raw `src/` + `plugins/`, the tarball runs
  `dist/`.
- **There is no CI workflow; `.github/` holds issue templates only.** The gate is
  `node --test tests/` locally plus `scripts/build.mjs`'s manifest assertion
  (`assertManifestIsBuilt`) in `prepack` — a new package subpath cannot ship
  nothing. The templates (`bug_report.yml`, `feedback.yml`, `config.yml`) are
  GitHub metadata, not a pipeline.

## OmniRoute (US-28)

Field-by-field rules and the degrade chain live in contexts.md §12 and
README.md § Configuring OmniRoute; what belongs here is the reasoning.

- **The pool's first slot is the whole point of the integration, not the provider.**
  Replacing slot 1 *in place* (keeping its weight, its index and the slot count)
  is what makes the gateway take pooled mechanical work before the bundled
  models without renumbering the `<base>-N` variants. That is also why
  `replacePrimarySlot()` refuses to stack a second slot on a provider the user's
  pool already routes on, and why the factory must run before the pool's
  `config` hook — the ordering in `src/index.ts` (agents → omniroute → pool) is
  load-bearing, not cosmetic.
- **A gateway is registered as a destination, never selected for the user.**
  No `whitelist` is written on any provider (lacode is not the author of this
  provider's model list), `cfg.model` is never touched, and opencode 1.18.34 has
  no hook to force a session's model — so the candidate order is presentation,
  not a routing decision. Exposing a gateway is the same merge-without-clobber
  promise made to agents and commands.
- **Failure is per-run, with no retry loop.** One warning and normal lacode
  behaviour for the rest of the process: re-probing a gateway nobody is running
  on every `config` hook is noise, not resilience, and the cost of being wrong is
  one process's preference rather than correctness — so the next start re-probes.
- **Selection state is in-process on purpose.** Stickiness, per-model error rate
  and cooldowns are a latency optimisation: losing them costs one process its
  preferences for one session, whereas sharing them would need a file, a lock and
  a reconciliation policy for a decision cheaper to recompute than to
  synchronise. Only transient statuses (429, 408, 5xx, or an unknown status) cool
  a model; a 4xx is the request being wrong and is surfaced rather than failed
  over four times.

## Actionable notifications (US-25)

The field-by-field wire rules live in contexts.md §10 and workflows.md §6;
what belongs here is the reasoning.

- **The answer rides home on the forced command's stdout, not on a new
  mechanism.** The desktop end of the hop is an ssh forced command, and a
  forced command's stdout is already carried back to whoever opened the
  connection. The channel was there, unused, and the notification went up over
  exactly that connection — so the answer comes back down it. A second
  connection, a listener, a port, a new key or an HTTP server would each be a
  new thing to secure, deploy and keep alive, for a channel that was free.
- **The button names are opencode's own reply values** — `once`, `always` and
  `reject` ("reject" is the server's word for deny, not ours) — so a click is
  already a valid answer and nothing has to be translated between the desktop
  and the reply route. A label ("Allow once", "Always allow", "Deny") is what
  the user reads; the name is what travels.
- **The plugin never picks the answer; only a click does.** Observing
  `permission.asked` decides nothing: the plugin registers no `permission.ask`
  hook, because that hook's `output.status` *is* the decision, and deciding a
  prompt inside a handler is not the same as answering the one the user was
  asked for. It forwards the answer the user made; it never originates one. A
  dismissed popup answers nothing, and the permission is left exactly as it
  was.
- **The request id travels in the environment, not in argv.** The helper's
  argv is a published contract that other tools and older receivers depend on,
  and the request id is not the user-facing part of a notification. The id is
  opaque besides: never shown, never passed to a command, never used to build
  an argument — only its emptiness is ever tested, and it is stripped of
  control characters on both ends because it arrives inside an
  attacker-controlled payload.
- **The scope is permissions only, and the buttons are Linux only.** A question
  is not answerable this way: the v1 SDK client this plugin has exposes no
  question API, and the v2 routes need a bound socket the default TUI does not
  have. And `notify-send --action` is the only one of the three channels that
  can offer a button — `osascript` and `terminal-notifier` have no action
  support — so a macOS desktop gets a plain notice and the answer is still
  given in the terminal.
- **A wait must be bounded, and it must outlive the transport's own.** An
  actionable send blocks for the click (`--action` implies `--wait`), so the
  desktop side waits ten minutes and the hop's deadline is stretched past it —
  an answer cut off by a timeout is worse than no answer at all. A plain
  notification keeps its short fire-and-forget deadline: a sleeping laptop must
  never hold an agent open.

## Dismissable notifications

The field-by-field wire rules live in contexts.md §10 and workflows.md §6;
what belongs here is the reasoning.

- **Only the desktop that raised a popup can close it.** The notification id
  is the daemon's handle on the popup, and it is known only where the popup was
  raised. So the plugin closes nothing: it asks the **helper**, which closes
  locally or forwards the request to the desktop over the hop. One code path,
  two topologies, and no second implementation of the close that could drift
  from the first.
- **The correlation key rides in the environment, not in the argv.** The
  helper's argv is a published contract — five fields, two CLI shapes — and the
  key is plugin bookkeeping that must not cost it one. The key is opaque
  besides: never shown, never used to build a command argument; only its
  emptiness and its `close:` prefix are ever tested, and it is stripped of
  control characters on both ends because it arrives inside an
  attacker-controlled payload.
- **A close request is a recognised value in the seventh wire field, not a
  command.** The field is empty when there is no key, so the field count never
  changes: an older sender still parses and an older receiver still ignores the
  field it does not know. One rule decides what a close request is, and both
  ends share it, because a marker only one side recognises is a payload that
  raises a blank popup.
- **The five-second floor is on the popup's own life, not on the
  interaction.** A popup the user is already looking past may fade — but only
  after it has been readable. The floor is measured from the moment the popup
  was raised, so a dismissal can never hide a notification the user had no
  chance to see.
- **A dismissal is best-effort and silent.** It is detached and unref'd, and it
  is **not** counted against the in-flight helper cap: dropping a close would
  leave a popup on screen for good, while dropping a notification costs one
  notice. A failed close logs a warning and changes nothing else — the popup
  stays, and the user is not told about it.

## One popup per session per kind

The flow lives in workflows.md §7 and the wire rules in contexts.md §10; what
belongs here is the reasoning.

- **A duplicate popup is the failure this design removes, and it had two
  independent causes — so it needs two independent mechanisms.** One popup per
  request inside a session, and one popup per event across processes. Fixing
  one and calling it done would have left the other, and the user would still
  see the same thing twice.
- **The cooldown could not be stretched to cover the cross-process case.** It
  is per **process** by construction: two opencode processes on the machine
  each keep their own, and opencode publishes its events through a shared
  store, so both see the same event. Only a shared file can say "this process
  is the one raising it" — the house pattern for a one-winner file
  (`src/lib/selfupdate.ts`'s `acquireLock`). The stale-claim takeover is a
  **compare-and-swap** (not unlink-then-create): two processes must not both
  delete a fresh claim and each think they won.
- **A claim that cannot be taken or read degrades to "notify".** A duplicate
  popup is a nuisance; a swallowed notification tells the user the agent
  finished and stops them watching. The failure direction is chosen, not
  incidental — and the same rule governs the id files: a popup that cannot be
  tracked cannot be closed later, but it is still up, and that is the part the
  user sees.
- **The claim window is the cooldown window (5 s).** The claim is the
  cross-process twin of the cooldown, so it can never swallow a notification
  the cooldown would have allowed, and it is never held longer than the thing
  it mirrors.
- **Our own claim never changes our own behaviour.** A process that already
  holds the claim for a (session, kind) is not a duplicate — it is the same
  process raising a second notification inside its own cooldown window — so
  the in-process cooldown stays the only gate.
- **The permission batch waits a moment, and only for permissions.** A burst
  of requests is one thing to answer, and only a popup that says "4 requests"
  can answer all of them — clicking one request answered that one and left the
  others to a 404. The settle window applies to the permission outcome alone:
  delaying a finished task to wait for a batch that will never arrive would
  delay it for nothing.
- **A request without an id is still an outstanding request.** It cannot be
  addressed, so it cannot be answered, but the user is being asked something
  and the popup must still say so — it is tracked under a placeholder, so the
  size of the set stays the number of asks, and it is skipped when the click
  answers the session's requests.
- **Terminal outcomes use a marker, not a lock, because a turn has one
  terminal moment.** A done and an error in the same turn are not two
  notifications — the error is the terminal moment and the done that follows
  is the idle event reporting the same moment. So the completion marker
  (`completion.<session>`) suppresses any second terminal popup for that
  session regardless of pid or age, and is released when the session goes
  busy again (a new turn), when it is deleted, or when a terminal popup fails
  to deliver. A lock with a window would have let
  the second one through once the window lapsed, or swallowed a later turn's
  popup if the window were too long; a marker that is cleared on the next
  busy event matches the turn boundary exactly. Non-terminal outcomes keep the
  5 s claim, because a blocked session must still announce promptly even
  inside the window. Both degrade to "notify" on failure: a duplicate popup
  is a nuisance, a swallowed notification stops the user watching.
## The active backlog / cartographer session

- [disputed] Earlier map text described `active.md` as a plugin-maintained rolling window in `src/lib/active-backlog.ts` with `normalizeBacklog()`/`maintainMap()` backlog handling. Current code does not contain `src/lib/active-backlog.ts` and `src/lib/map-schema.ts` treats only the five navigation files (`MAP_FILES`/`NAVIGATION_FILES`); cartographer/session retirement remains in `context-autoupdate`. — See `src/lib/map-schema.ts`, `src/plugins/context-autoupdate.ts` (verified 2026-11-06)
- **The cartographer's session is retired, not nested and not archived.** It is
  created with no `parentID`, so it lands in the user's root session list, where
  automatic runs bury real work. Nesting it under the triggering session is unsafe: `pool.bindChild` adopts a fresh child into any claim the parent holds without a target, which is exactly what a root has while its own explore tasks are in flight, so the reaper would abort the cartographer as though it were the hung task. `retireSession()` writes the transcript, deletes the session, and verifies deletion by reading it back (retry once). — See `src/plugins/context-autoupdate.ts` (retireSession) (verified 2026-11-06)

## Event log retention

- **A second sweep exists because the first one cannot bound a live session.**
  `scripts/retire-old-sessions.mjs` (§15) takes a session away only when the
  whole session is old, so the log of a session that is still being used grows
  without a bound for as long as the session lives — and the session's events
  are a second copy of everything the transcript already holds. Pruning **rows
  by age** is the only thing that bounds that half, so `scripts/prune-old-events.mjs`
  (§16) exists separately rather than as a flag on the session sweep: the two
  remove different things, and only one of them can be aimed at a live session.
- **The candidate set is walked by key, never by OFFSET.** The selection pages
  through the ids with `WHERE id > <last id of the previous page>`, and there is
  no `OFFSET` anywhere in the tool. A page that moves while the table is
  written to — and this table is written to by every running opencode — would
  skip rows and repeat them under `OFFSET`, so a limit would count the same row
  twice and leave a hole in the middle of the window. The id is the cursor
  because the id is also the clock (contexts.md §16), and the primary key index
  answers the comparison as a range scan.
- **The id era is a floor, not a ceiling.** The millis an event id carries are
  truncated to 36 bits, so an id only orders rows within one era of 795.4 days.
  A window longer than the era is therefore **clamped** to the whole days since
  the era's start, and the run says so rather than honouring it: a prefix
  computed in an earlier era would compare against every row in the table and
  call rows that are hours old old. Rows older than the era belong to sessions
  the session sweep removes with their events, so they are not this tool's
  business (contexts.md §15, §16).

## Image paste

- **The commands enter through a command hook, not a model tool.**
  `/image-in-cb` and `/image` are user actions, and `command.execute.before` is
  where the command's outgoing parts can be edited before dispatch — the image
  joins the message the user is already writing, and the user decides when it
  happens. The hook returns immediately for every other command, so the feature
  costs nothing unless it is invoked (contexts.md §17, workflows.md §12).
- **The `FilePart` carries a base64 data URL; the file on disk is not the
  transport.** The part's `url` is `data:<mime>;base64,…`, so the message carries
  the image itself; the content-addressed file under the image directory is a
  dedupe/archive side effect keyed by SHA-256, not the thing the model reads.
  Confidence: high on the behaviour; the "self-contained transport" reason is
  inferred from how the part is built.
- **A failed paste changes nothing and says so once.** No image, an oversize
  image, an unsupported format, or an unexpected throw leaves the command's
  parts untouched and raises one warn log plus a warning toast; the command still
  runs with the user's text. An image is an enhancement, never a reason to fail
  the message.
- **`/image` degrades per file, not per message.** Unlike the clipboard arm, a
  bad path, an oversize file or an over-cap file is skipped while the remaining
  images still attach, and the skips are collapsed into one aggregate toast
  rather than one per file. Duplicate bytes within the same message are deduped
  silently, so re-listing a file is not reported as a problem. Confidence: high
  on the behaviour; the "one toast, not N" motivation is inferred from the
  aggregate message.

## Release host sync

- **A publish is also the fleet deploy.** `postpublish` runs `scripts/sync-hosts.mjs`
  and then `./bin/oc-sync`, so the published tarball is installed and the config
  tree is synced to every host. `sync-hosts` remains the registry-package path and
  `oc-sync` the config-tree path (contexts.md §18, workflows.md §13). — See
  `package.json`, `scripts/sync-hosts.mjs`, `bin/oc-sync` (verified 2026-11-27)
- **A down host does not fail a publish.** The default exit is 0 even when a
  host failed; only `LACODE_SYNC_STRICT=1` lets a failed host fail the run, and
  an unexpected throw prints no value because a parse error could quote the
  config and its provider credentials. Publishing the package is the release; a
  host that is off is deploy lag, not a broken release. Confidence: high on the
  behaviour; the reason is inferred.
- **The remote config is rewritten locally because `opencode plugin -g -f`
  appends.** The CLI adds the specifier to the plugin array instead of replacing
  a previous LaCode entry, so the script reads the document, collapses every
  LaCode-shaped entry into one at the published version while carrying over its
  options object, takes a `.bak-lacode-sync` backup, writes only when the
  document changed, and re-reads to verify. Trusting the CLI to "update" the
  entry would leave two entries and an old working-tree install in front
  (contexts.md §18).
- **A host that cannot run the helper is a warning, not a failure.** The install
  has landed; only the notification helper needs node 22 or newer or an
  executable `~/bin/lacode`, because node 12 cannot parse the published ESM
  bundle. Reporting that host as failed would hide the difference between "did
  not receive the release" and "received it but cannot play a sound or show the
  buttons" (workflows.md §13).
- **A publish waits for the registry before touching hosts, and a poisoned
  install cache is cleared and retried once.** `npm publish` returns 202 while
  the tarball is still being processed, so an immediate sync would send every
  host into a 404; polling `npm view` first costs a few seconds and avoids that.
  opencode's installer cache can also hold a stale or partial copy of the
  version, so a failed first install is retried once after clearing that cache
  rather than failing the host outright. Confidence: high on the behaviour; the
  "poisoned cache" motive is inferred from the cleanup step.

- **Standby slots replace triggered capacity without rewriting the pool.** Standby slots (standby: true or a standby section in pool.txt) are parsed into the same ordered list but are not normal capacity: routing uses them only for the deficit left by a primary that is trigger-blocked (cooling >= LONG_COOLDOWN_MS or quarantined). A short cooldown does not spend a standby. The refresh preserves the standby block when rewriting primaries. — See src/lib/pool.ts routingSlots(), scripts/refresh-pool.mjs extractStandbyBlock(), docs/USER-STORIES.md US-52 (verified 2026-12-10)
- **Cross-protocol reasoning replay never benches the pool.** A cross-protocol error (isCrossProtocolText()) is filed as CROSS_PROTOCOL_REASON and is neither struck nor cooled; the claim is released, the parent/slot pair is recorded in s.crossPairs, and routing prefers slots on the caller's provider. — See src/lib/pool.ts isCrossProtocolText(), src/plugins/agent-pool.ts parentModelOf()/recordCrossPair(), docs/USER-STORIES.md US-51 (verified 2026-12-10)
- **Reactive refreshes may reuse recent scores.** scoresFresh() (TTL SCORES_TTL_MS, default 3h) and refreshPlan() allow only capacity/degraded runs to skip the full scan; scheduled/manual/model-missing always scan. A missing/invalid/future/thin score file is treated as stale; 0 disables the cache. — See scripts/refresh-pool.mjs scoresFresh()/refreshPlan()/SCORES_TTL_MS, docs/USER-STORIES.md US-53 (verified 2026-12-10)
- **The paid last resort supports up to two cheap opencode-go models.** paidReserveCandidate() returns winners (top 2), buildPool() always writes up to two lastresort lines after the standby block, and bind() creates base-paid and base-paid2 variants that are auto-allowed and gated by the rolling cash budget. — See scripts/score-models.mjs paidReserveCandidate(), scripts/refresh-pool.mjs buildPool(), src/plugins/agent-pool.ts bind(), docs/USER-STORIES.md US-54 (verified 2026-12-10)
