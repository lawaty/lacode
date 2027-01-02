# LaCode — User Stories

> Ultimate opencode setup for Go users

Every story below is a behavioural contract, not a feature wish. Each one is
traceable to a pain point the author actually hit, and each carries acceptance
criteria written so that a test can assert them mechanically. Every row of the
Coverage table has a test file.

**Reading the criteria.** Every criterion is written as *Given … When … Then …
* so that it maps to one test case. "Given" is a state or fixture, "When" is a
single action (usually a hook invocation or a script run), "Then" is an
observable result — a routing decision, a file on disk, an exit status, a log
line. Criteria that cannot be observed without a running server are not in this
document; everything here is testable offline with a stub client and a
`mkdtempSync` state directory.

**Terminology.** A *slot* is one entry in `presets/free-tier.json`, carrying a model, a `weight` and an optional `ceiling`. A slot's `weight` is its per-pass budget: the number of concurrent claims one pass may add before the next slot is preferred. Its `ceiling` (max parallel sessions) is the hard cap and defaults to the weight. A *pass* is one declaration-order sweep of the slot list; when every usable slot has reached its weight, later passes fill toward each slot's ceiling. There is no slot cap, and a model may appear on more than one line — each line is its own slot with its own weight and ceiling. Preference is by declaration order, never by weight. A *base* is a pooled agent type (`explore`), and its slot holders are `<base>-<slot>`, hidden in `opencode.jsonc`. A *claim* is a running spawn recorded in `claims.<pid>.json`. A *context map* is the five navigation files plus `vocab.md` in `.lacode/context/` (migrated from legacy `.opencode/context/`) described in Epic G.

---

## Epics and the pains behind them

| Epic | Pain point it solves |
| --- | --- |
| **A — Cost control** | Quota exhaustion. Routine work (grep, reading, cartography) consumes the same expensive budget as design work, and the main model is spent on file listing. |
| **B — Provider resilience** | Provider limits. Free-tier quotas are per-provider and per-minute, so a long session hard-fails the moment one provider's window closes, even while three other providers sit idle. |
| **C — Hang recovery** | Hangs. A wedged or silently-stalled subagent holds its slot forever; one bad task stalls the session with no error and no timeout. |
| **D — Notifications** | Parallel sessions. With several sessions open, work finishing — or a question blocking — is invisible unless you happen to be looking at that terminal. |
| **E — Remote hosts** | Remote SSH notification. Work runs on remote hosts, so notifications raised there die on that host's nonexistent desktop instead of reaching the local one. |
| **F — Adoption and safety** | Installability. A personal config cannot be adopted safely: it either clobbers what you already have, or needs manual surgery before it runs. |
| **G — Context and cost** | Cold exploration. Every task starts by re-discovering the structure of the codebase from scratch, so the same layout is re-read — and re-paid for — on every single run. |
| **K — Autonomy modes** | Stalls. A long run stops for every routine permission, or waits for a human to answer a question the agent could decide itself, even when its own recommendation is clear. |

---

## Epic A — Cost control (route bulk work off the expensive model)

### US-1: Bulk exploration runs on cheap/free subagents
**As an** opencode user paying per token, **I want** file reading and searching delegated to cheap subagents, **so that** my main model's budget goes to design work instead of grep.

**Story ID(s) for tests:** US-1
**Acceptance criteria:**
- [ ] Given the root agent `build` with read/glob/grep denied, When a read-family tool is invoked, Then the call is denied and the agent is pointed at an exploration base rather than executing inline.
- [ ] Given a pooled base such as `explore` is spawned, When the plugin rewrites the spawn, Then the concrete model selected is a slot declared in `presets/free-tier.json`.
- [ ] Given a pool whose slots are all zero-cost, When N exploration spawns run, Then none of them is dispatched to a paid model.

### US-2: One knob selects the exploration/implementation model
**As a** user, **I want** to change which model handles delegated work without editing prompts, **so that** I can change cost strategy in one place.

**Story ID(s) for tests:** US-2
**Acceptance criteria:**
- [ ] Given the pool preset is edited to swap a slot's model, When a pooled spawn is routed, Then the new model is used with no change to any agent prompt in `opencode.jsonc`.
- [ ] Given `opencode.jsonc` hard-codes a model for a pooled agent, When the plugin boots, Then it warns that the hard-coded value is overridden and that `presets/free-tier.json` wins.
- [ ] Given a slot declares an invalid `weight`, When the pool loads, Then it falls back to weight 1 and warns, rather than dropping the slot.

### US-3: Reproducible cost benchmark
**As a** maintainer, **I want** a script that measures the token/cost of a representative task with and without the pool, **so that** any savings claim is measured rather than asserted.

**Story ID(s) for tests:** US-3
**Acceptance criteria:**
- [ ] Given the benchmark script is run against a fixed task prompt, When it executes, Then it reports token counts and cost for the pooled run and the unpooled run from the same input.
- [ ] Given a slot's model is free, When the benchmark prices it, Then its cost is 0 rather than unknown or omitted.
- [ ] Given the benchmark runs with no network access, When it cannot reach a pricing source, Then it fails loudly instead of reporting 0 cost for a paid model.

### US-23: The pool takes any model; free is the shipped default, not an enforced rule
**As a** user, **I want** the pool to accept whatever models I give it and only default to free ones, **so that** I keep full control of what the pool runs on instead of being second-guessed about it.

**Story ID(s) for tests:** US-23

This is the policy behind US-1 and it does not contradict US-7. The pool exists to take **mechanical** work — reading, searching, mechanical edits, cartography — off the main model, so the bundled preset ships free models: that is what those tokens cost when you have not said otherwise. It is a **default, not a restriction**. LaCode holds no opinion about which models a user may run: no whitelist, no filter, no per-model rule beyond the structural `provider/model-id` shape a slot must have to be addressable at all. There is no cost advisory either — a plugin that guesses what a model costs from a pinned snapshot it does not ship would be advisory theatre, so the shipped default is expressed once, in `presets/free-tier.json`, where a user reads it and edits it.

The reconciliation with US-7 is that **acceptance and endorsement are different claims**: the pool accepts anything, and the preset states what it is for.

**Acceptance criteria:**
- [ ] Given the bundled preset, When its slots are priced against the pinned models.dev snapshot, Then every slot is free or very cheap, and any slot the snapshot cannot price is named as unknown rather than assumed to be free.
- [ ] Given a pool configured with any arbitrary `provider/model-id` string — a paid one, an exotic one, an invented one — When the plugin boots and a spawn is routed, Then the model binds verbatim and runs, with no warning about it, no rejection of it, and no special-casing of it.
- [ ] Given the shipped preset, When a user reads it, Then it says the pool is for mechanical work, and says they MAY substitute their own list via `~/.config/lacode/pool.json`, so the free default never reads as a prohibition.
- [ ] Given no price information exists for a configured model, When the plugin boots, Then it is silent: the pool does not inspect, fetch, or infer prices at all, because a default is expressed in the preset and not enforced at runtime.
- [ ] Given a paid or exotic model is configured in the pool, When a spawn is routed, Then it is routed to that model exactly as any other slot would be, because rejecting it would break US-7.

---

## Epic B — Provider resilience (weighted model pool)

### US-4: Automatic failover when a provider rate-limits
**As a** user on free tiers that hit per-provider limits, **I want** subagents to move to a different provider automatically, **so that** long sessions do not fail.

**Story ID(s) for tests:** US-4
**Acceptance criteria:**
- [ ] Given a spawn fails with a rate-limit-shaped error, When the error is serialized and matched, Then the offending model is marked cooling and a cooldown file is written for it.
- [ ] Given model A is cooling and another slot is usable, When the next spawn is routed, Then the pick is a different usable model, never the cooling one.
- [ ] Given a pooled task completes with an empty result, When the task hook returns, Then that model is benched for `empty response`, the result explains the bench, and the next spawn routes to another slot.
- [ ] Given two distinct models on one provider fail with transient, non-quota errors inside ten minutes, When the second failure is recorded, Then every slot on that provider is benched for one flat `provider-degraded` window and the next spawn routes to another provider.
- [ ] Given a provider-degraded window lapses, When a probe answers on one of its models, Then that model is re-admitted without a restart, because the bench was evidence about the provider, not a strike against the model.
- [ ] Given every model is cooling, When a spawn is routed, Then the spawn is refused explicitly with a message naming the cooling slots and their reasons, and no model is routed to.
- [ ] Given a limit error names a reset time, When the cooldown is recorded, Then the stated reset is used instead of a guessed backoff.

### US-5: Slots fill in declaration order in one pass, with repeats
**As a** user, **I want** work to prefer the first slot and spill to later slots only when the earlier ones are full, **so that** a healthy preferred model is used before later slots and no slot is used while an earlier usable slot has room.

**Story ID(s) for tests:** US-5
**Acceptance criteria:**
- [ ] Given live claims, When the pool has room, Then the lowest-index usable slot whose load is below its weight is chosen, and a slot declared later is not used until every earlier usable slot has reached its weight.
- [ ] Given a model appears on more than one line, When the pool loads, Then each line is its own slot with its own weight, and the later line adds seats at its own position.
- [ ] Given a slot is cooling or unavailable, When its position comes up, Then it is skipped and the pass continues to the next slot.
- [ ] Given a claim is released, When the next spawn is routed, Then the slot that freed capacity is preferred again in declaration order; no stored position keeps it waiting.
- [ ] Given every usable slot is at its weight, When another spawn is routed, Then it goes to the least-loaded usable slot as overflow, and the pool never refuses work while at least one slot is usable.
- [ ] Given all slots carry equal weight, When spawns are routed, Then the same ordered one-pass fill applies.
- [ ] Given per-slot load is read, When it is asserted, Then a slot's load never exceeds its weight except through overflow.

### US-6: Live pool visibility
**As a** user, **I want** to see per-slot load and which model is cooling and why, **so that** I understand where my subagents are going.

**Story ID(s) for tests:** US-6
**Acceptance criteria:**
- [ ] Given claims are held by several processes, When the status view is requested, Then it shows every process's claims and the aggregate load per slot.
- [ ] Given a model is cooling with a stated reason, When the status view is requested, Then the model is listed as cooling together with that reason.
- [ ] Given a claim file is older than the dead-file threshold, When the status view is computed, Then the stale claim is pruned rather than counted.
- [ ] Given a slot is at its weight, When the status view is requested, Then it is not marked as the slot the next spawn would take while any usable slot is below its weight; when every usable slot is at its weight, the least-loaded slot is marked next.
- [ ] Given the pool is filling, When the status view is requested, Then it shows whether the next spawn is a normal pick or overflow.

### US-60: Read-only operator pool CLI view
**As an** operator, **I want** a local read-only `lacode pool` view, **so that** I can inspect pool state from the terminal without changing routing or exposing pool internals to the model.

**Story ID(s) for tests:** US-60
**Acceptance criteria:**
- [ ] Given shared pool state exists, When `lacode pool [status]` renders a snapshot, Then it shows every slot with model, status, load/ceiling, cooldown remaining (`BACK`), per-slot agent-base counts (`AGENTS`), and optional bucket/reason when present.
- [ ] Given slot state, When status is derived, Then it is one of `open` (not blocked by shared state; provider credentials/catalog not checked), `cooling`, `full`, `quarantined`, `standby`, `standby·armed` (standby trigger currently met per the shared routing predicate; credentials/catalog not checked), `standby·in`, `last-resort`, or `last-resort·in`.
- [ ] Given claim/quarantine files, When the view computes load and health, Then expired claims are not counted toward load/full/active/`AGENTS` (runtime claim-expiry rules) and expired quarantine records do not mark a slot quarantined.
- [ ] Given a non-ENOENT state/config read failure, When the view renders, Then the failure is surfaced as a `warning:` line rather than a zeroed/empty table.
- [ ] Given `lacode pool watch [--interval ms]`, When it runs, Then it polls the shared state dir each tick (fresh state), uses the alternate screen only on a TTY, restores cursor/screen on quit/Ctrl-C, quits on `q`/Esc, and prints a single snapshot plus a stderr hint when not a TTY.
- [ ] Given pool state has no priority-session concept, When the view renders, Then it shows `AGENTS` grouped by agent base and no priority-session field.
- [ ] Given this is a local operator CLI view, When the feature is used, Then it does not expose pool tools to the model (consistent with existing internal-only status tooling).

### US-7: Non-free models still work
**As a** user who wants a paid model in the pool, **I want** to supply any model list, **so that** the pool is not restricted to free tiers.

**Story ID(s) for tests:** US-7
**Acceptance criteria:**
- [ ] Given a slot names a paid model, When the pool loads, Then the slot is accepted and routed to without a free-tier filter rejecting it.
- [ ] Given a model id contains a vendor prefix with slashes (e.g. `openrouter/nvidia/model:free`), When it is split into provider and model id, Then the split is on the first slash only and the id tail is preserved.
- [ ] Given a pool file declares more slots than the built-in warning threshold, When the pool loads, Then every entry is kept and a warning names the count; there is no slot cap.
- [ ] Given a provider configured with **no** `whitelist` key, When the config hook binds a slot on that provider, Then no `whitelist` is written for it, because an absent whitelist already allows every model the provider offers.
- [ ] Given a provider the pool never names a slot on, When the config hook runs, Then that provider entry is left exactly as it was, with no `whitelist` key added.
- [ ] Given a provider that already carries a `whitelist`, When the config hook binds a slot model on it, Then the model id is appended and every entry the user wrote is preserved in order.
- [ ] Given any provider after the config hook has run, When its whitelist is inspected, Then it is either absent or non-empty, because an empty allowlist names no model at all and opencode deletes the provider outright.

`provider.<name>.whitelist` is an **allowlist**, not a to-do list: opencode
deletes every model a provider offers that the whitelist does not name, and
deletes the provider itself if nothing survives. An absent whitelist is the open
form — everything is allowed. That makes writing one where the user had none the
single most destructive thing the plugin could do, since a list holding only the
pool's models silently deletes everything else they run there. So appending is
correct exactly when a whitelist exists (it is a real restriction, and the pool
models would otherwise resolve to nothing) and is not merely unnecessary when one
does not.

### US-28: A local gateway (OmniRoute) is registered as an ordinary provider
**As a** user running a local OpenAI-compatible gateway, **I want** LaCode to register it so its models are selectable and I can name one in my pool, **so that** *I* decide whether pooled work drains through it instead of the bundled models.

**Story ID(s) for tests:** US-28
**Acceptance criteria:**
- [ ] Given `omniroute.enabled` with a reachable gateway, When the config hook runs, Then LaCode registers a `provider.omniroute` entry exposing the gateway's models (everything it lists, or filtered by `models`/`combo`), and writes NOTHING into the pool.
- [ ] Given any pool source (bundled preset, `pool.json`, `pool.txt`, or `options.models`), When OmniRoute is enabled and healthy, Then every slot resolves exactly as it would without the integration — the slot list is unchanged, so opting in means the user lists `omniroute/<model>` themselves.
- [ ] Given a pool slot naming an `omniroute/<model>`, When the pool resolves and binds, Then that slot routes as an ordinary slot, and the pool does not warn the provider is missing, because OmniRoute registers the provider before the pool's config hook runs.
- [ ] Given OmniRoute is disabled, enabled with an invalid block, unhealthy, or returns no usable models, When the config hook runs, Then no provider is registered, no pool slot changes, and a failure is warned about once.
- [ ] Given the gateway is unreachable, When pooled work runs, Then the only thing affected is a slot that names `omniroute/<model>`; every other slot keeps working, because the plugin never put an `omniroute` slot in the pool.

### US-31: A limit that hangs is killed, and the retry lands on a slot that answers
**As a** user whose provider has run out of allowance, **I want** the stalled task killed and the retry sent to a slot that is not on cooldown, **so that** one exhausted provider does not strand the session.

A limit does not always arrive as an error. Sometimes the provider accepts the request and then says nothing, and opencode keeps retrying the refused model — so the task is neither done nor failed, and the session waits on a provider that has already said no. The plugin has to end that wait itself: abort the stalled session, cool the model that was refused, and let the retry pick a slot that answers. When the provider names itself, the whole provider is benched; when it does not, only the model the session was running on is cooled — that is the one the refusal is evidence about.

**Story ID(s) for tests:** US-31
**Acceptance criteria:**
- [ ] Given a pooled session's provider reports a limit in a retry status that names no provider, When the status is handled, Then the model that session is running on is cooled and a cooldown file is written for it.
- [ ] Given a pooled session reports a limit and then goes silent, When the limit is handled, Then that session is aborted and its claim is released, so the slot is not held by a task that will never answer.
- [ ] Given the refused model is cooling, When the caller retries the spawn, Then the retry is routed to a different slot whose model is not on cooldown.
- [ ] Given a limit names its provider, When the limit is handled, Then every slot on that provider is cooled and a slot on another provider is not.
- [ ] Given a limit-shaped error whose text is exactly `limit reached` and which carries no status code, When the error is matched, Then the model is cooled and the in-flight session is aborted.
- [ ] Given an error whose text is `context limit reached`, When the error is matched, Then nothing is cooled and nothing is aborted, because a prompt that is too long is not a provider quota.
- [ ] Given a session stalls with no limit signal at all, When the reaper sweeps, Then the session is aborted, its model cooled, and the next spawn routes to a slot that is not on cooldown.
- [ ] Given a provider reports a transient upstream outage rather than a limit, When the status is handled, Then the model starts on a short window (60s) instead of the quota window and the session is still aborted; repeated outage errors inside the 30-minute decay window double the window (60s → 2m → 4m → 8m…, capped) and each counts toward the 4-strike quarantine.
- [ ] Given a transient outage was cooled, When the same model later fails with a real limit inside the decay window, Then the cooldown escalates from strike 2 (30m) rather than restarting at strike 1; only a clean real task, refresh retry, quarantine TTL, or a full cooldown reset clears the remembered strikes.

### US-51: Routing follows strict pool order, and a cross-protocol replay never benches the pool
**As a** user with a prioritized ordered pool, **I want** every spawn routed to the earliest usable slot and a cross-protocol replay to fail over without benching the model, **so that** the pool head is always used first and a `reasoning_details`/`provider_metadata` mismatch cannot poison the whole pool.

A subagent replays the caller session's assistant history, including the reasoning blocks its model produced. opencode refuses to carry those blocks onto a model served by a different protocol. Routing still follows strict declaration order — the earliest available slot under its ceiling (and large enough for the prompt) wins regardless of the caller's provider. To keep a cross-protocol rejection from cascading, pooled targets strip reasoning/provenance before replay, a cross-protocol error is never strike-counted or cooled, and the failed parent/slot pair is excluded for that caller's next pick while the slot stays usable for other parents.

**Story ID(s) for tests:** US-51
**Acceptance criteria:**
- [ ] Given an ordered pool, When a spawn is routed, Then the earliest declared slot that is available and under its ceiling wins, regardless of the caller's provider; a later slot is chosen only when earlier slots are cooling/quarantined, at capacity, or too small for the prompt.
- [ ] Given the caller runs on provider P and an earlier-declared slot on another provider has room, When the spawn is routed, Then the earlier slot wins; provider choice is decided when the pool is built, not at routing time.
- [ ] Given a background probe is in flight, When a spawn prefers a TTL-verified slot, Then it picks among trusted slots with the same capacity, context, and declaration-order rules and does not overflow the only verified slot while another routable slot has room.
- [ ] Given the pool has no usable slot at all, When the spawn is routed, Then it still refuses with `undefined`.
- [ ] Given a `reasoning_details`/`provider_metadata` cross-protocol error is observed for a spawn, When it is classified, Then it is filed as `cross-protocol` and the target model is neither struck nor cooled.
- [ ] Given a cross-protocol error released a spawn, When the caller retries, Then the failed parent/slot pair is excluded from that caller's next pick while the slot remains routable for other parents (falling back to the full set only when every candidate is excluded).
- [ ] Given an assistant message produced by a model other than the request target, When the request is prepared, Then its reasoning parts and `provider_metadata`/`reasoning_details` fields are removed so the replay cannot fail, while the target model's own reasoning is preserved — except when the target is a pooled slot, in which case ALL reasoning is stripped (including same-model reasoning), because opencode's `interleaved` emission adds `reasoning_details` even when empty and the gateway rejects it; the pooled model's `interleaved` emission is also disabled via `chat.params`.

### US-52: Standby slots replace triggered capacity without rewriting the pool
**As a** user whose pool loses slots to long cooldowns or repeated short failures, **I want** a set of standby slots that are used only to replace the lost capacity, **so that** the pool stays useful without rewriting `pool.txt` at runtime and the primary returns by itself when it recovers.

The primary slots are followed by a standby section in the same file (`# --- standby ---`, or `standbySlots` in JSON). Standby models are injected as ordinary hidden variants at startup, so they are routable with no restart. They are **not** normal capacity: routing uses them only for the deficit left by a primary that is trigger-blocked — cooling for at least an hour (trigger 1), quarantined for the cycle after repeated short failures (trigger 2), or **available but already saturated at its ceiling** (unmet overflow demand). A short cooldown without demand pressure does not spend a standby, and when no primary is usable at all standbys carry the work (Unit K). Because standbys come later in the one ordered list, the primary wins again the moment it is usable. Nothing rewrites the file at runtime. Standby entries in the refreshed pool may use the same providers as the primaries when spare models are available (paid-reserve providers remain disjoint), and quarantine expires after a bounded TTL (1h in survival mode, 6h otherwise), is lifted by a clean real task on the model or the refresh retry probe, and is never lifted by a background/preflight probe merely answering. Probe success ends the cooling window while retaining the strike count, and a durable per-model failure streak survives probe re-admission so repeated failures still reach the 4-strike quarantine.

**Story ID(s) for tests:** US-52
**Acceptance criteria:**
- [ ] Given a flat pool with a `# --- standby ---` section, When it is parsed, Then the entries after the marker are standby slots and the earlier entries are not.
- [ ] Given a JSON pool with a `standbySlots` array, When it is parsed, Then those entries are standby slots.
- [ ] Given healthy primaries below their ceilings, When routing picks, Then it never chooses a standby, because standbys are not extra normal capacity.
- [ ] Given all healthy primaries are at their ceilings, When routing picks, Then a standby absorbs the overflow.
- [ ] Given a primary cooling for at least the long-cooldown threshold, When routing picks, Then a standby replaces the lost capacity.
- [ ] Given a primary cooling for only a short window and no saturated primary, When routing picks, Then no standby is spent.
- [ ] Given a quarantined primary, When routing picks, Then a standby replaces its capacity.
- [ ] Given when no primary is usable at all (even on short cooldowns), When routing picks, Then standbys carry the work.
- [ ] Given a primary that has recovered, When routing picks, Then the primary is preferred over the standby again.
- [ ] Given a pool with a standby block, When the refresh rewrites the primaries, Then the standby block is preserved and excluded from the structure and slot counts; standby candidates exclude already-selected primary/paid models and paid-winner providers, but may use a provider already present in the primaries.
- [ ] Given a quarantined model, When a clean real task completes on it or the next refresh's retry probe answers it, Then the quarantine is lifted; when its TTL elapses it is re-admitted automatically; otherwise it stays for another cycle.
- [ ] Given a cooling model, When a background cooldown probe or route preflight answers, Then the cooling window ends but its strike record (count + last) is retained on disk and in memory, its quarantine is not cleared, and the next failure escalates from the retained strike; four strikes inside 30 minutes quarantine it.
- [ ] Given a model fails repeatedly with transient endpoint-unavailable errors inside 30 minutes, When the windows are recorded, Then each failure escalates the window (60s → 2m → 4m → 8m…) and counts toward the same 4-strike quarantine; provider-wide `provider-degraded` benches stay flat and do not count as strikes.

### US-54: The paid last resort is two cheap opencode-go models, truly last and cash-capped
**As a** user who does not want to pay often but also does not want a task delayed, **I want** two cheap paid opencode-go models as the final fallback with a cash budget, **so that** a total free-pool collapse still completes while paid spend stays bounded.

The paid tier sits after the standby block in the one ordered list; it is consulted only when no free primary or standby is usable, never for overflow. The scan keeps the two cheapest eligible opencode-go models (blended input+output per 1M, context ≥100k, chat+tool) as weight-2 `lastresort` lines, always written so the tier stays warm. `paidReserve` is **cents per paid slot per rolling hour** (default **0 = opt-in**; `true` = 5¢/slot; `0` disables). Each paid spawn is charged from the tokens the session used times the model's price carried on the line, so the budget is real spend. Paid variants are auto-allowed; the cash budget is the gate. A budget change takes effect on the next opencode restart.

**Story ID(s) for tests:** US-54
**Acceptance criteria:**
- [ ] Given the scan found at least two eligible paid opencode-go models, When the pool is built, Then two `lastresort` lines are written after the standby block, each weight 2, carrying the model's input/output price, regardless of the budget.
- [ ] Given only one eligible model, When the pool is built, Then exactly one paid line is written.
- [ ] Given the free primary and standby tiers are unusable, When a spawn is routed, Then the paid tier is used only after them.
- [ ] Given N paid slots, When variants are bound, Then every `<base>-paidN` ordinal is created and auto-allowed (not just the first two).
- [ ] Given `paidReserve` is `0` or absent, When a spawn would need the paid tier, Then it is refused with a "paid reserve is disabled" error.
- [ ] Given a budget of 5¢ per slot and two paid slots (10¢/h), When the accumulated spend reaches 10¢ in the rolling hour, Then the next paid spawn is refused until the window rolls over.
- [ ] Given a paid session's token usage and the model's per-1M price, When it completes, Then its cost in cents is added to the rolling spend.
- [ ] Given the rolling hour elapses, When the spend is read again, Then the budget is reset.
- [ ] Given `paidReserve` is enabled and a paid last-resort slot is cooling within its final 15 minutes, When the proactive cooldown probe runs, Then the paid slot is probed and re-admitted if it answers; given `paidReserve` is `0`, Then the automatic probe skips paid slots.
- [ ] Given a large estimated prompt, When a paid spawn reserves budget, Then its reservation is at least the nominal per-slot allowance and grows with the estimated input tokens; the gate uses a fresh snapshot of in-flight paid claims.

### US-59: Pool routing and refresh stay diverse and recover from parallel pressure
**As a** user running many subagents against free-tier providers, **I want** the router and refresher to resist provider concentration, parallel races, and long-lived benches, **so that** one saturated provider cannot cascade into total pool collapse.

**Story ID(s) for tests:** US-59
**Acceptance criteria:**
- [ ] Given concurrent spawns in one process, When they route, Then an in-process mutex serializes snapshot → pick → paid gate → acquire so claims spread across slots; `LACODE_POOL_ROUTE_MUTEX=0` restores the old path.
- [ ] Given a chosen slot becomes unavailable or over ceiling during preflight awaits, When the spawn is about to acquire, Then it re-snapshots and re-picks at most once (excluding the stale model), or fails with no-routable-slot using the fresh snapshot.
- [ ] Given a background probe holds `s.probing`, When a spawn preflights, Then it prefers a verified slot, then a usable non-recently-benched slot, before any blind pick.
- [ ] Given the primary pool is built, Then `opencode-go` fills the head first (up to 3 slots at weights 4/3/3, capacity 7-10), then the provider-diverse middle favors one slot from each provider before a repeat (shared-account providers max 1 slot at w1/w2; per-model providers max 2 slots at w2/w1), and `opencode` fills the last slots (up to 2 at w3 with `b:opencode`).
- [ ] Given a shared or unknown T2 provider is selected, Then its generated line carries `b:<provider>` (or its declared shared bucket) so one quota death benches all its slots; per-model providers emit no bucket.
- [ ] Given weights arrive out of range, Then the writer clamps them to the tier cap (T2 max w2, `opencode-go`/`opencode` max w4) with a warning, fresh healthy picks win over retained failed slots, and primary output never exceeds `POOL_SIZE`.
- [ ] Given the refresh enforces diversity, Then `opencode-go` and `opencode` are exempt, T2 keeps its shared 1 / per-model 2 slot caps and a 30% share safety cap measured against the whole free pool, standbys may share providers with primaries while paid winners stay disjoint from primaries, and a scarcity of fewer than four rankable providers relaxes the score floor by 15.
- [ ] Given an `# exclude-provider: name until <date>` directive, When the date has passed, Then the exclusion lifts automatically.
- [ ] Given fewer than 40% of free slots are usable, When the survival monitor ticks, Then survival mode engages: probe cadence tightens to 5 minutes, quarantine TTL shortens to 1 hour, and a structured transition event is emitted.
- [ ] Given overflow (all usable slots at ceiling), When routing picks, Then it prefers the provider with lower aggregate load before slot index ties.
- [ ] Given the plugin runs, Then `pool_status` reports the usable-slot ratio and spawn metrics (attempted/routed/no-slot/limit-failovers/cancelled-no-cause), and an hourly metrics event is logged.

### US-58: A mid-work interruption uses a fresh pool-routed spawn, and cooldowns reflect real limits
**As a** user whose sub-agent slot gets rate-limited mid-work, **I want** the parent to start a fresh sub-agent routed by LaCode to a healthy slot with the interrupted task's context, **so that** work continues on usable capacity instead of looping on the failed slot or over-benching healthy providers.

The cancellation receipt presents the fresh handoff spawn first; resuming the interrupted `task_id` is only a fallback when that slot/provider has recovered, and is suppressed while the slot is cooling. The handoff file carries the objective, stop point, and recent activity. Rate-limit cooldowns honour a longer provider reset but never drop below a short floor, and a slot is not re-picked immediately after a mid-work rate-limit. Long (`daily-quota`) benches require genuine provider daily wording; generic quota/rate-limit, timeout, DNS, reset, credit, or scan failures use short or normal backoff, never a computed midnight reset. Standbys tolerate one transient scan streak, and only genuine rate-limit rows create rate-limit exclusions.

**Story ID(s) for tests:** US-58
**Acceptance criteria:**
- [ ] Given a cancelled task part with a child session, When the receipt is patched, Then it lists starting a fresh sub-agent from the handoff before resuming `task_id` (suppressing resume while the failed slot is cooling), and the handoff file contains Objective and Where-it-stopped sections.
- [ ] Given a rate-limited mid-work failure with a 1s stated reset, When the next spawn or resumed child is routed, Then the failed slot is cooled for at least the 120s floor and routing picks a different healthy slot.
- [ ] Given a quota/rate-limit strike with a short stated window, Then its cooldown is at least the rate-limit floor; a longer provider-stated window is honoured; non-quota causes keep their normal base cooldown.
- [ ] Given a compound stated window followed by unrelated numbers/text, Then only the first contiguous descending h/m/s run is parsed.
- [ ] Given a transient/scan failure (DNS, reset, timeout, credit, empty response, generic quota), Then no `daily-quota` record or midnight reset is created; genuine provider daily wording still produces daily handling.
- [ ] Given a standalone standby row with `failStreak` 1, Then it stays eligible; with a current failure row or a repeated streak it does not.
- [ ] Given a timeout row with a heavy `retryAfter`, Then it is not treated as a rate-limit exclusion.

### US-39: The pool refresh completes, retries what failed, and never starves
**As a** user relying on the scored pool, **I want** the refresh to finish even when the machine reboots, **so that** the pool is never stranded on stale scores and a transient provider failure does not erase a model I was using.

A daily scan was killed by a reboot mid-run, and because systemd records a trigger when the service starts, `Persistent=true` did not retry it. The refresh now runs every 12 hours and catches a calendar slot missed while the machine was off, but it deliberately has no startup trigger: a scan five minutes after boot ran on a cold network, timed out, and wrote those timeouts as long benches. It scans the core providers first under a wall-clock budget, keeps previous rows for providers it could not finish, and preserves the last measured score of a model that failed transiently. A PID lock keeps the 12-hour run and a retry timer from racing.

**Story ID(s) for tests:** US-39
**Acceptance criteria:**
- [ ] Given the installed timer, When it is rendered, Then it has `OnCalendar=*-*-* 00/12:00:00` and `Persistent=true` (and no `OnStartupSec`), and the service has `TimeoutStartSec=infinity`.
- [ ] Given a scan reaches its wall-clock budget, When the scores are written, Then unscanned and truncated providers keep their previous rows, so a partial run cannot shrink the pool.
- [ ] Given a model failed transiently (timeout, rate limit, credit), When selection runs, Then its last measured score is retained and a retry is scheduled on the bounded degraded cadence (default 15 minutes), honouring a sooner provider reset. A passed reset still rechecks on that cadence so early recovery is caught, and the canary probes only cooling members, never a healthy one.
- [ ] Given a scan probe times out or fails on the network, When the scan finishes, Then that model is **not** benched; only a scan-confirmed quota/rate limit is benched (at its stated reset, else a short 15-minute fallback), so a cold boot can never turn every slot into a cooldown.
- [ ] Given a permanent failure (401, 403 agreement, 404), When selection runs, Then the model is not retried and does not fall back to a previous score.
- [ ] Given three consecutive provider-level timeouts or network errors during a scan, When the breaker trips, Then the scan stops probing that provider, keeps its previous rows, and names the provider as degraded.
- [ ] Given enough other providers to fill the pool, When selection runs, Then up to two `opencode` slots are reserved last with weight 3 and `b:opencode`.
- [ ] Given two refreshes overlap, When the second starts, Then it skips while the lock is held, and a lock left by a dead PID is reclaimed.

### US-40: A degraded scan never shrinks the pool, and recovery is detected within minutes
**As a** user whose providers degrade for minutes to hours, **I want** the refresh to keep the working pool through the outage and restore it as soon as the degradation lifts, **so that** a transient outage never strands me on two slots and I never wait a full cycle for the recovery.

A refresh once replaced a healthy ten-slot pool with a two-slot scan because nothing stopped a degenerate selection from being written. The writer now refuses any selection below half the previous pool (minimum four slots) and keeps the previous file, and before scanning it checks the live opencode status: when opencode's serving path reports degraded and the pool is intact, the scan is skipped entirely and a recheck is scheduled on the degraded cadence. A rate-limited run rechecks on that same bounded cadence (default 15 minutes), honouring a sooner reset: models sometimes recover before their stated window, and a probe against a still-limited model costs nothing. The canary probes only members that carry a cooling record, so a healthy model is never spent on a recheck.

**Story ID(s) for tests:** US-40
**Acceptance criteria:**
- [ ] Given a healthy pool and a scan that returns fewer slots than half of it (minimum four), When the refresh finishes, Then the previous pool file is left untouched, the refusal is logged, and a recheck is scheduled on the degraded cadence (default 15 minutes).
- [ ] Given a scan that drops the opencode-go head or the opencode tail the current pool has, When the refresh finishes, Then the previous pool is kept even at full count, because the structure is the contract.
- [ ] Given opencode's serving path reports a hard outage on the live status and the current pool is structurally intact, When the refresh runs, Then no scan is started, the pool is kept, and a recheck is scheduled on the degraded cadence (default 15 minutes).
- [ ] Given the status reports degraded (latency, elevated errors) rather than down, When the refresh runs, Then the scan proceeds as normal, because models routinely answer while the page says degraded.
- [ ] Given any failed run with a stated reset hours out, When the retry is scheduled, Then the recheck is bounded to the degraded cadence (default 15 minutes), and a sooner reset is honoured.
- [ ] Given a failed run whose stated reset has already passed, When the retry is scheduled, Then it still rechecks on the bounded cadence so a model that recovered early is caught.
- [ ] Given the degradation lifts, When the next scheduled recheck runs, Then a full scan restores the pool instead of waiting for the next 12-hour slot.
- [ ] Given a thin or missing pool, When a fuller scan completes, Then it is always written — the guard only ever blocks shrinking, never recovery.
- [ ] Given the status endpoint is unreachable, When the refresh runs, Then the scan proceeds as before, because an unknown signal must never block a refresh and the write guard still protects the pool.

### US-41: The pool keeps its structure through any outage and shows its state
**As a** user relying on the pool, **I want** members to be benched in place instead of deleted, recovery to be cheap, and the slot states visible, **so that** no outage can shrink the pool, no recovery takes longer than minutes, and I can see what each slot is doing.

Selection retains current members unless the run proved them hard-dead (gone, credential, agreement, credit); a healthy-but-capped model is still decided by the caps. The refresh writes a flat `scan-kept` cooling record for every kept-but-transiently-failed member — the runtime already honours it and re-admits the model on the first answering probe — and clears stale benches for members that answered. The status page is a hint only: sick providers probe last, nothing is ever skipped or benched because of it. Degraded retries run a canary over the current members first and scan fully only when one stops answering. The internal pool status view shows each cooling slot's absolute expiry, the structural verdict, the last refresh age, and the status hint.

**Story ID(s) for tests:** US-41
**Acceptance criteria:**
- [ ] Given a current member whose probe failed transiently, When selection runs, Then fresh healthy picks win first and the member is retained (marked retained) only in a remaining seat with its weight normalized to the tier cap, and head/tail positions are never vacated.
- [ ] Given a current member that is healthy but capped out, When selection runs, Then it is not retained — the caps decide.
- [ ] Given a model absent from a cleanly scanned catalogue, When selection runs, Then it is dropped as hard-dead, not retained.
- [ ] Given a retained member, When the refresh finishes, Then a flat `scan-kept` cooling record benches it without entering the strike memory, and a member that answered has any stale bench cleared.
- [ ] Given a scan-kept bench, When any probe watches the model answer, Then it is re-admitted without waiting out the window.
- [ ] Given a degraded page, When the refresh runs, Then sick providers only probe last; nothing is skipped or benched because of the page.
- [ ] Given a degraded retry, When it runs, Then it probes only the current members first and scans fully only when one stops answering; if the score file is still inside the reactive TTL, fresh scores are reused instead of a full scan, and once stale a full scan runs.
- [ ] Given a scan confirms a model hit a rate limit/quota window, When selection runs, Then that model's stale success score is not selected into the pool and it is not offered as a standby, because it is known unusable until the window lapses.
- [ ] Given cooling slots, When the internal pool status view renders, Then each shows its absolute expiry, plus the structural verdict, last refresh age, and status hint.

### US-53: Reactive refreshes reuse recent scores instead of re-scanning
**As a** user whose pool is mostly cooling, **I want** reactive refreshes to reuse a recent scan rather than re-probe the whole catalogue, **so that** recovery does not burn minutes and requests on an expensive scan that cannot find anything new.

The full catalogue scan is the expensive part of a refresh. Recovery speed comes from the targeted cooldown probe and the canary (every 15 minutes), not from the scan, so a capacity- or degradation-triggered refresh with fresh scores can rebuild the pool from them. Scheduled, manual, and model-missing runs always scan; only capacity/degraded runs may reuse. A missing, invalid, future, or thin score file is treated as stale, and `0` disables the cache.

**Story ID(s) for tests:** US-53
**Acceptance criteria:**
- [ ] Given a score file generated within the TTL (default 3h), When a capacity or degraded refresh runs, Then the scorer is not invoked and the pool is rebuilt from the cached scores.
- [ ] Given a score file older than the TTL, When a capacity or degraded refresh runs, Then a full scan runs.
- [ ] Given a fresh score file, When a scheduled, manual, or model-missing refresh runs, Then a full scan still runs, because membership correctness and explicit runs always scan.
- [ ] Given a score file with a missing, invalid, or future `generatedAt`, When any refresh runs, Then it is treated as stale and a full scan runs.
- [ ] Given a selection below the pool-size floor, When a reactive refresh runs, Then it is treated as stale and a full scan runs.
- [ ] Given a TTL of `0` (or `LACODE_SCORES_TTL_MS=0`), When a reactive refresh runs, Then the cache is disabled and a full scan runs.
- [ ] Given a skip, When the pool is rendered, Then pool.txt is written only if the rendered text differs, so a skip never churns the file or lies about freshness.

---

## Epic C — Hang detection and auto-recovery

### US-8: Wedged subagent is detected and aborted
**As a** user with many parallel sessions, **I want** a silent or stuck subagent killed automatically, **so that** one bad task cannot stall my session forever.

**Story ID(s) for tests:** US-8
**Acceptance criteria:**
- [ ] Given a claim has exceeded its TTL and produced no recent activity, When the reaper sweeps, Then that claim's process is aborted.
- [ ] Given the reaper is idle, When its timer interval elapses, Then a sweep runs on its own, and a sweep also runs on the next pooled spawn without waiting for the timer.
- [ ] Given a claim is young and active, When the reaper sweeps, Then it is left alone.
- [ ] Given a claim is swept, When the sweep completes, Then the total reaped count increases and a greppable log line names the reaped claim.
- [ ] Given a claim has a tool call in flight, When the reaper sweeps, Then hung/stalled judgment is suspended (the absolute ceiling still applies) and the claim is exempt from the heartbeat TTL.
- [ ] Given a claim has exceeded the absolute 30-minute ceiling, When the reaper sweeps, Then it is aborted as `overran` however much activity it emitted.
- [ ] Given a claim has recorded no meaningful progress for 10 minutes even while emitting keepalive traffic, When the reaper sweeps, Then it is aborted as `stalled`; a streaming delta, completed tool call, step-finish tokens, completed assistant message, or todo/compaction counts as progress, while busy/retry pings and `session.updated` churn do not.

### US-9: Capacity recovers without restart
**As a** user, **I want** the aborted slot returned to the pool, **so that** throughput returns without restarting opencode.

**Story ID(s) for tests:** US-9
**Acceptance criteria:**
- [ ] Given a claim is reaped, When the next routing decision is made, Then the freed capacity is available and is not still counted as in use.
- [ ] Given a claim file's owning process is gone, When claims are read, Then the file is pruned as dead and its capacity returned.
- [ ] Given an orphaned temporary claim file exists, When claims are read, Then the orphan is cleaned up rather than counted.
- [ ] Given a reaper sweep empties the backlog, When routing resumes, Then no manual intervention or restart is required.

### US-10: Hangs are surfaced, not silent
**As a** user, **I want** to know a hang happened and was reaped, **so that** I can investigate rather than wonder why an agent vanished.

**Story ID(s) for tests:** US-10
**Acceptance criteria:**
- [ ] Given a claim is reaped, When the reaper reports, Then the log names the reaped session and the reason (`hung` on silence, `stalled` on no meaningful progress, or `overran` at the ceiling), and the internal pool status view counts each tier using the same rule.
- [ ] Given the reaper is armed, When it starts, Then a single greppable line records that it is armed and on what interval.
- [ ] Given a reaper sweep fails internally, When the sweep is reported, Then the failure is reported through the app log and never thrown out of the hook.

---

## Epic D — Notifications for parallel sessions

### US-11: Notification when a session finishes
**As a** user running many parallel sessions, **I want** a desktop notification when a session goes idle or errors, **so that** I can work elsewhere and know when to return.

**Story ID(s) for tests:** US-11
**Acceptance criteria:**
- [ ] Given a session went busy and is now idle, When the idle event fires, Then a `done` notification is delivered and stays on the desktop until the user closes it.
- [ ] Given a session ends with an unrecognized error, When the error event fires, Then an `error` notification is delivered, it bypasses the duplicate-suppression cooldown, and it carries the error's own message.
- [ ] Given a recognized rate-limit or quota error, or a user abort, When a session error event fires, Then no failure notification is raised — the pool already handles the former and the user already knows the latter.
- [ ] Given a session that never went busy, When it goes idle, Then no notification is sent.
- [ ] Given a subagent session or a cartographer session, When it goes idle, Then it is suppressed.
- [ ] Given the notify helper exits non-zero or writes to stderr, When the result is evaluated, Then the delivery is reported as failed rather than sent.

### US-12: Notification when a question is asked
**As a** user, **I want** to be notified when opencode is blocked waiting on my input, **so that** a pending prompt is never silently blocking a session.

**Story ID(s) for tests:** US-12
**Acceptance criteria:**
- [ ] Given a question is asked, When the event fires, Then a `question` notification is delivered that includes the question's text.
- [ ] Given a subagent session asks a question, When the question fires, Then the notification is still delivered, because the parent cannot proceed until the user answers and a blocked child is not background noise.
- [ ] Given a session has a parked question, When the idle event that follows fires, Then no duplicate "finished" notification is sent.
- [ ] Given a parked question is replied to, rejected, or the session errors, When that event fires, Then the pending entry is cleared and the next real completion notifies again.
- [ ] Given a question and a completion occur inside the same cooldown window, When both are evaluated, Then they are not deduplicated against each other.

### US-57: A nested subagent question is auto-rejected and announced
**As a** user running delegated subagents, **I want** a question asked from a deeply nested subagent session to be rejected automatically and reported, **so that** an unanswerable prompt cannot silently hang the child while I am never given a real place to answer it.

**Story ID(s) for tests:** US-57
**Acceptance criteria:**
- [ ] Given a question is asked from a session nested at depth >= 2 (its parent session also has a parent), When the `question.asked` event fires, Then the plugin rejects that question request and delivers a notification announcing it was auto-rejected as unanswerable, including the question headline, so the subagent can proceed on its own.
- [ ] Given a question is asked from a depth-1 subagent session (its parent is the root session), When the event fires, Then the question is not auto-rejected and the normal question notification is delivered unchanged.
- [ ] Given the session-depth lookup fails or is inconclusive, When a question is asked, Then the guard fails open and the normal question flow continues (no spurious rejection).

### US-25: Notification when opencode asks for permission
**As a** user, **I want** to be notified when opencode is blocked asking me for permission — including permission to reach a directory outside the worktree — **so that** a silent permission prompt is never mistaken for a hung agent, and so that I can allow or deny it where the notification reaches me instead of going back to the terminal.

**Story ID(s) for tests:** US-25
**Acceptance criteria:**
- [ ] Given a permission is requested, When the `permission.asked` event fires, Then exactly one notification is delivered naming the permission type and the path or pattern being requested.
- [ ] Given a subagent session asks for permission, When the prompt fires, Then the notification is still delivered, because the parent cannot proceed until the user answers and a suppressed subagent prompt is the silent stall this story removes.
- [ ] Given opencode asks to reach a directory outside the worktree, When the prompt fires, Then the notification names that directory, resolved from `metadata.parentDir`/`metadata.filepath` and with the trailing glob trimmed, because a glob is not something the user can judge.
- [ ] Given the permission is granted, denied, or dismissed, When `permission.replied` fires, Then no notification is sent — the prompt was the thing worth interrupting for, not the answer — and only the parked-session block is cleared.
- [ ] Given a session is parked on a permission prompt, When the idle event fires, Then no "finished" notification is sent, because nothing finished.
- [ ] Given the plugin observes a permission prompt, When it handles the event, Then it registers no `permission.ask` hook and mutates nothing in the payload — that hook's `output.status` is the permission decision itself, and deciding a prompt inside a handler is not the same as answering the one the user was asked for. A permission is answered through the server's own reply route, and only when the user says which answer they meant.
- [ ] Given a `permission` notification is raised, When it is evaluated against the cooldown, Then it bypasses it, since an unannounced block is the failure this story exists to remove.
- [ ] Given a permission prompt on Linux, When the notification is delivered, Then it is exactly one notification carrying three buttons — **Allow once**, **Always allow** and **Deny** — and the click raises no second notification.
- [ ] Given one of those buttons is clicked, When the answer comes back over the hop the notification came up, Then the permission is answered with that button's meaning through the server's reply route; the button names are opencode's own reply values (`once`, `always` and `reject` — the server's word for deny), so a click needs no translation to become an answer.
- [ ] Given the popup is dismissed without a button being chosen, When the notification returns, Then nothing is answered and the permission is left exactly as it was.
- [ ] Given the permission was already answered in the terminal, When a button is clicked, Then the reply is a no-op and is not reported as a failure.
- [ ] Given the desktop is a macOS one, When the same prompt is delivered, Then it is a plain notice with no buttons, because `osascript` and `terminal-notifier` have no action support and the answer still has to be given in the terminal there.
- [ ] Given a question is asked, When its notification is delivered, Then it carries no buttons and answers nothing, because a question is not a permission: the v1 client this plugin has has no question API at all, and the v2 routes need a bound socket the default TUI does not have.

### US-29: Notification sounds distinguish outcomes and can be switched off
**As a** user running many parallel sessions, **I want** each notification to arrive with its own sound, **so that** I can tell a finished session from a question or a permission prompt without looking at the popup.

**Story ID(s) for tests:** US-29
**Acceptance criteria:**
- [ ] Given any of the four outcomes, When its notification is delivered, Then it carries that outcome's own sound name — `done`, `question`, `permission` or `error` — and no two share one, so the four are distinguishable by ear alone.
- [ ] Given a notification raised on a remote host, When it reaches the desktop, Then the sound plays where the notification is delivered and never on the opencode host, because a headless host has no speakers for you to hear.
- [ ] Given no sound player is installed, or the player cannot start, When the notification is delivered, Then the notification is delivered unchanged and only the sound is skipped, because a missing audio tool must never cost you the alert itself.
- [ ] Given a notification is raised, When its popup is shown, Then its sound starts as part of the same operation — with the popup, not after the user answers an actionable prompt — and when no popup is shown (no channel, or the popup fails) no sound plays, because the popup and its sound are one atomic operation.
- [ ] Given the plugin option `sound` is `false`, or `LACODE_SOUND` is `0`, `false`, `off` or `no`, When a notification is delivered, Then its sound is `none`; when both are set the environment wins over the option, and any other value — a typo included — leaves sound on, because a misspelt variable must not be how you get silence.
- [ ] Given a sound name that is not one of `none`, `done`, `question`, `permission` or `error`, When it arrives, Then it is treated as `none` and never becomes a path or a command, because the hop carries data only (see US-18).

### US-30: A notification fades once you are working in that chat
**As a** user with several sessions open, **I want** the popup of the session I am working in to close itself, **so that** a notice I have already dealt with stops sitting on my screen waiting for an X I was never going to press.

A popup the user is already looking past has said everything it is going to say: once they answer the permission, answer the question, or type into that session's chat, the answer is on their screen already. So the popup fades on its own — but never sooner than five seconds after it was raised, because a notice nobody could read is no notice, and a popup nobody touched still waits for them, exactly as before.

The popup belongs to its session: working in one chat closes that chat's popup and no other. The close is the **helper's** job, never the plugin's, because the popup lives on the desktop and only the desktop knows the notification id the daemon gave it. One code path, two topologies: the helper closes locally, or over the hop where the popup was actually raised.

**Story ID(s) for tests:** US-30
**Acceptance criteria:**
- [ ] Given a notification has been delivered, When the user answers a permission, answers a question, or types into that session's chat, Then that session's notification closes by itself, without the user clicking the popup's close button.
- [ ] Given a notification was delivered less than five seconds ago, When the user works in that chat, Then the notification stays until five seconds have passed, because a notice nobody could read is no notice.
- [ ] Given the user works in one session's chat, When another session still has a popup up, Then that popup stays: a notification belongs to its session, and only that session's user is looking at it.
- [ ] Given the user never works in that chat, When the notification was delivered, Then it stays until the user closes it, exactly as before.
- [ ] Given a permission popup is closed this way, When the permission was already answered in the terminal, Then nothing is answered twice: the close takes the popup down and answers nothing.
- [ ] Given the notification was delivered by a session on a remote host and reached the desktop over the tunnel, When the user works in that chat, Then the popup on the desktop closes too, because the popup lives on the desktop and only the desktop knows its notification id.

### US-34: A recovered slot announces itself once, and each slot can stay quiet
**As a** user running a pool whose slots are rate-limited at different times, **I want** a slot that becomes usable again to raise one notice — and to be able to silence that notice for individual slots, **so that** I hear about capacity coming back without being told about slots I do not care about.

A cooldown that was a rate limit is the one kind of recovery worth announcing: when its window lapses or a probe finds the model answering, the capacity is genuinely back. Pool availability notices (rate-limit reset, overload cleared) are in-opencode popups only, never OS desktop push notifications; session/question/permission notifications are unchanged. An outage, an auth failure or a missing model is not fixed by waiting, and announcing those would be noise. Several opencode processes share one pool, so the notice is claimed per model and spoken once. The notice follows the provider: `opencode` and `opencode-go` slots announce by default, every other provider is quiet, and any slot can override either way with `notify:on`/`notify:off` (or `"notify": true`/`"notify": false`). The notice names a model, so a model declared on several lines is announced if any of its lines allows it.

**Story ID(s) for tests:** US-34
**Acceptance criteria:**
- [ ] Given a slot was cooling for a quota/rate-limit reason, When its window lapses or a probe finds it answering, Then one in-opencode popup (toast) with the title `LaCode: rate limit reset` names the recovered model, and no OS desktop push notification is raised for pool availability.
- [ ] Given a slot was cooling for an auth failure, a missing model or a short outage, When that cooldown ends, Then no reset notice is raised, because waiting does not fix those and the alert would be noise.
- [ ] Given the same pool is shared by several opencode processes, When a slot recovers, Then exactly one process speaks, and the others stay silent.
- [ ] Given a slot's line sets `notify:off` (or its JSON entry sets `"notify": false`), When that slot recovers, Then no reset notice is raised for it and no cross-process claim is consumed, while other enabled slots still announce.
- [ ] Given a model appears on several lines, When it recovers, Then it is announced if any of its lines has `notify` on, and is silent only when every line opts out.
- [ ] Given a slot sets no notify, When it recovers, Then the notice is raised for an opencode or opencode-go slot and not raised for any other provider, because those providers stay quiet unless asked.
- [ ] Given `notify` is changed in a watched pool file, When the file is saved, Then the new setting applies without a restart.

---

## Epic E — Remote hosts over SSH

### US-13: Notification reaches the local desktop from a remote host
**As a** user working on a remote machine over SSH, **I want** notifications from remote sessions delivered to my local desktop, **so that** remote work still notifies me.

**Story ID(s) for tests:** US-13
**Acceptance criteria:**
- [ ] Given a notification is raised on a remote host, When it is delivered, Then the local desktop shows it.
- [ ] Given the remote host has no desktop session of its own, When the notification is delivered, Then the username and bus path come from the local-user marker, never from the remote `id -u`/`id -un`.
- [ ] Given the notification travels to the forced-command receiver, When it arrives, Then its urgency and icon are validated against a whitelist before `notify-send` is invoked.
- [ ] Given the notification is sent, When it crosses the hop, Then it is passed as a single self-delimiting argument and never interpolated into a shell string (see US-18 for why it cannot be four).
- [ ] Given the session outlives the terminal it was started from, When the tunnel's original owner disconnects, Then notifications still arrive because the tunnel is a supervised unit rather than a login side effect.

### US-14: Tunnel degrades safely
**As a** user, **I want** the tunnel to fail silently when unreachable rather than blocking or erroring, **so that** a flaky connection never breaks my session.

**Story ID(s) for tests:** US-14
**Acceptance criteria:**
- [ ] Given the remote host is unreachable, When a notification is attempted, Then it fails without blocking or throwing out of the hook.
- [ ] Given the notification helper is missing, When the plugin looks for it, Then it warns once and continues working.
- [ ] Given the sync script runs many ssh calls while a tunnel is live, When each call is made, Then forwardings are cleared on that call so it does not compete for the tunnel port.
- [ ] Given a notification arrives at the receiver with an argument that is not whitelisted, When it is validated, Then it is rejected rather than forwarded to `notify-send`.

### US-18: Notification content survives the SSH hop intact
**As a** user on a remote host, **I want** the notification's text to arrive on my local desktop whole, **so that** a hop which fails quietly is not also a hop that delivers nothing.

**Story ID(s) for tests:** US-18
**Acceptance criteria:**
- [ ] Given the notification crosses the hop, When it is passed, Then it is one newline-delimited argument, because ssh concatenates everything after the host into a single command string and starts the forced command with no positional parameters.
- [ ] Given the forced command is started, When the payload arrives, Then it is read from `$SSH_ORIGINAL_COMMAND` and never from `$1`–`$4`, which are always empty over ssh.
- [ ] Given a body containing spaces, punctuation or glob characters, When it arrives at `notify-send`, Then it is byte-identical to what the remote sent.
- [ ] Given a payload containing shell metacharacters (`$(…)`, backticks, `;`, `&&`) or extra fields, When the receiver handles it, Then it is parsed as data only: nothing is executed and the argument list passed to `notify-send` is unchanged.
- [ ] Given a payload that cannot be understood at all, When it arrives, Then the receiver still exits 0 and pops up what it received, rather than failing the hop.

### US-26: A local notification is delivered on macOS, not only on Linux
**As a** user whose desktop is a Mac, **I want** a notification to actually appear when a session finishes, **so that** installing the package on macOS is not the same as getting no notifications at all.

**Story ID(s) for tests:** US-26
**Acceptance criteria:**
- [ ] Given the notification is raised on macOS, When it is delivered locally, Then it goes to `osascript` — or to `terminal-notifier` if `osascript` is not installed — and not to `notify-send`, which does not exist there.
- [ ] Given the channel is chosen, When it is picked, Then it is decided by `process.platform` and by which binary is actually installed, never by guessing, every non-macOS/non-Windows platform keeps the `notify-send` call it has always made, and Windows 10/11 uses `powershell-toast` as its first choice.
- [ ] Given the title and the body reach `osascript`, When the script runs, Then they are passed as arguments to an `on run argv` handler and never concatenated into the script source, because both fields are attacker-influenced text — a session title, a file path, a command.
- [ ] Given a body containing `"`, `'`, `;`, `$(…)` or backticks, When the macOS send runs, Then it reaches `display notification` byte-for-byte as data and nothing is executed.
- [ ] Given a machine has no notifier for its platform, When a notification is sent, Then the result is a failed delivery with a reason and no exception, and `lacode doctor` names the channel that would run — or reports that there is none — instead of reporting a binary that is not used there.
- [ ] Given the CLI runs on macOS, When the send does not complete, Then it is still bounded by a timeout, exactly as on Linux.
- [ ] Given the notification hop, When it is documented, Then the doc leads with the shipped path — the npm-installed plugin, a direct ssh hop (`ControlMaster`) set up by `lacode tunnel setup`, and the portable `lacode receive` forced command that delivers through the cross-platform adapter chain (`notify-send`, `osascript`/`terminal-notifier`, or Windows toast) — and marks the reverse-forward scripts (`bin/oc`, `bin/oc-notify`, `bin/oc-notify-receiver`, `bin/oc-sync`) as the author's own scripts, so a user is not sent to debug a script that was never meant to run on their machine.
- [ ] Given a machine without GNU `timeout` or with bash older than 4.0, When `bin/oc-sync` runs, Then it refuses **before** touching anything, names each missing prerequisite, and names the `lacode` subcommand to use instead. It must never report a misleading cause: the host list is read with `mapfile`, so without it the run dies at "no hosts configured" — a confident wrong answer that sends the reader to edit `.env`.
- [ ] Given `bin/oc-notify-receiver` runs where `notify-send` does not exist, When it is invoked, Then it exits non-zero and names both the missing channel and the portable path, because its stderr reaches whoever opened the ssh connection and nobody else, and a bare "command not found" reads as a desktop that quietly stopped notifying.
- [ ] Given the payload is parsed, When the receiver splits `$SSH_ORIGINAL_COMMAND`, Then it splits on newlines only using constructs that exist in bash 3.2 as well as bash 5, and the suite **proves the split by running the receiver** rather than by finding the word `mapfile` in the file. Under bash 3.2 — the version macOS ships — a bash-4-only builtin leaves every field at its default, so the popup says "LaCode" with an empty body and no error anywhere: the same silent blank notification the argv bug causes, reached through a different door.
- [ ] Given the whole suite, When it runs on macOS, Then it passes there too. Checks that exercise the Linux-only shell scripts **skip** on a machine that cannot run them, each naming the specific missing prerequisite (a bash version below 4.0, an absent GNU `timeout`) rather than passing silently.
- [ ] Given the local notification channel differs by platform, When a test asserts on the notifier's argv, Then it reads **every** channel's stub rather than only `notify-send`. A Mac picks `osascript` and never invokes `notify-send` at all, so a suite that stubbed only `notify-send` would pass on Linux, read an empty log on a Mac, and in the process invoke the runner's real `osascript` against a desktop session that is not there.

---

## Epic F — Adoption and safety

### US-15: One-line install with sane defaults
**As a** new user, **I want** installing LaCode to require one config line and no manual setup, **so that** I get value immediately.

**Story ID(s) for tests:** US-15
**Acceptance criteria:**
- [ ] Given a fresh machine with no LaCode config, When the install runs, Then one config line is sufficient and no further manual step is required.
- [ ] Given no configuration is present at all, When LaCode boots, Then it falls back to shipped defaults and still functions.
- [ ] Given the plugin package is installed, When its peer dependency is unmet, Then the requirement is declared rather than silently duplicated inside the package.
- [ ] Given the published manifest, When a plugin loader looks for an entry point, Then it finds one in both shapes a resolver may consult — a top-level `main` and `exports["./server"]` — while `exports["."]` keeps pointing at the same built plugin, and the documentation states plainly that these are forward-compatibility metadata and **not** a fix for opencode 1.18.35, where the bare specifier still loads nothing.
- [ ] Given an opencode that does not load the bare specifier, When the reader follows the install documentation, Then the README offers a numbered procedure that holds **whichever version they run** — write the bare specifier and restart, verify with `opencode agent list`, and only if the agents are still missing while the package is installed, add a `file://` entry and restart — rather than instructions scoped to one build. Each step is justified by what the previous step showed, not by what the reader's version is known to do.
- [ ] Given a version nobody has tested, When the reader checks the version table, Then **every** row other than the measured one is marked untested or unknown, the README claims no loading behaviour for any version it has not run, and it tells the reader to follow the procedure rather than to read the table as coverage of their build. The one row that does claim behaviour records the evidence behind it, and says that installing the package and then silently dropping it is what was measured.
- [ ] Given any operating system, When the reader needs the package directory to build a `file://` entry, Then the path comes from `opencode debug paths` rather than a hardcoded root, and any literal path in the document is marked as an illustration of one platform's layout instead of a value to copy. Where a platform's cache root has not been established, the README says so rather than guessing it.
- [ ] Given a macOS user, When they look for what works on their machine, Then the README documents macOS: the plugin runs there, notifications are delivered through `osascript` or `terminal-notifier`, paths still come from `opencode debug paths` with no asserted macOS cache root, and the remote-host and tunnel scripts are marked Linux-only rather than implied to run there.
- [ ] Given a user whose cache holds an installed package, When the plugin's agents are nevertheless absent, Then the README distinguishes that from a failed install (an empty cache directory) and points at the loader workaround, so "installed" and "loaded" are never reported as the same fact.

### US-16: Merges, never clobbers
**As a** user with an existing opencode config, **I want** LaCode to add its agents/commands only where absent and never overwrite my own definitions, **so that** installing it cannot break my setup.

**Story ID(s) for tests:** US-16
**Acceptance criteria:**
- [ ] Given an agent of the same name already exists in the user's config, When LaCode merges, Then the user's definition is left untouched.
- [ ] Given a command of the same name already exists, When LaCode merges, Then the user's definition is left untouched.
- [ ] Given a merge adds an agent, When it is written back, Then every pre-existing key in the file survives the round trip unchanged.
- [ ] Given merging runs twice in a row, When the second run completes, Then the result is identical to the first (idempotent).

### US-17: Single off switch
**As a** user, **I want** one option to disable LaCode's config injection entirely, **so that** I can recover instantly if something misbehaves.

**Story ID(s) for tests:** US-17
**Acceptance criteria:**
- [ ] Given the off switch is set, When LaCode boots, Then no agent, command, or rule is injected into the user's config.
- [ ] Given the off switch is set, When the bootstrap runs, Then it makes no writes at all.
- [ ] Given the off switch is unset, When LaCode boots, Then injection behaves exactly as before — disabling is the only behavioural difference.

### US-24: Tool grants are documented, not injected, because a plugin cannot set them
**As a** user who keeps a global `"tools"` block, **I want** to know that per-agent tool grants must be declared in my own config, **so that** browser automation is not silently denied on the agents that need it.

A plugin cannot set per-agent tool grants. opencode folds an agent's `tools` into its permission list **at config-load time**, inside the schema decode that runs before any plugin is called; a plugin's `config` hook mutates the already-decoded object, so the fold never re-runs and any injected `tools` value is read by nothing. A `tools: { "playwright_*": true }` grant on the exploration and implementation tiers would therefore be dead code asserting a rescue it never performs. The fix is not to inject it — it is to tell the truth about it and document the one-line fix the user can apply themselves.

**Story ID(s) for tests:** US-24
**Acceptance criteria:**
- [ ] Given the config hook runs on a config that globally disables a tool namespace, When the agent set is injected, Then no injected agent carries a `tools` field at all — not on the four exploration and implementation tiers, and not on any hidden pool variant.
- [ ] Given a config with a global `"tools"` block, When LaCode is asked to inject, Then every other agent field it does own — `permission`, `prompt`, `description`, `temperature`, `mode`, `hidden` — is still written, so the removal is scoped to the one field the host folds before the plugin runs.
- [ ] Given the README, When a reader looks for what the plugin injects, Then the tool-grant limitation is stated plainly, above the injection list rather than buried under it, and a minimal copy-pasteable example of declaring the grants in the user's own config is shown.
- [ ] Given a reader who has never seen the source, When they read the README section, Then the load-time-folding reason is given in one sentence, so the grant is not re-added on the belief that it is merely missing.

---

### US-27: The package keeps itself current, without npm and without being asked
**As a** user who installed LaCode once, **I want** each new release to reach my machine automatically, **so that** I never have to learn that opencode freezes the plugin version and hand-clear a cache to upgrade.

opencode's plugin cache is **write-once**. It resolves `@lawaty/lacode` to an exact version once and never re-resolves — not on restart, not with `opencode plugin -g -f`, not with a range pin, not with a tagged config spec (all four verified against opencode 1.18.34). A published release therefore reaches a client only when something installs it into that cache again, and nothing in opencode ever does. The plugin has to do it itself, and it may assume only one tool: the opencode binary the code already runs inside.

**Story ID(s) for tests:** US-27
**Acceptance criteria:**
- [ ] Given a client runs the plugin and the registry reports a newer version, When the check runs, Then the plugin reinstalls its own cache entry in the background and logs one line naming the old and new version, and startup is never blocked on the registry.
- [ ] Given the check ran recently, When the plugin loads again within the interval, Then the registry is consulted at most once per interval, so a session start never waits on npm and npm is not hammered.
- [ ] Given a machine with neither npm nor bun, When an update runs, Then it is performed by the opencode binary alone, because that is the one tool every client is guaranteed to have.
- [ ] Given an update is installed, When the running session continues, Then it keeps its loaded code and the new version takes effect on the next start, and the log line says exactly that.
- [ ] Given two opencode processes start together and both find an update, When they race, Then a cross-process lock ensures only one performs the install.
- [ ] Given `selfUpdate: false` in the plugin options or `LACODE_NO_SELFUPDATE=1` in the environment, When the plugin loads, Then it performs no check at all.
- [ ] Given the registry is unreachable, When the check runs, Then it is silent, records nothing that would suppress a later retry forever, and never throws into opencode.
- [ ] Given a plain source checkout rather than an opencode cache install, When the check runs, Then it does not attempt to reinstall, so a development tree is never overwritten.
- [ ] Given `lacode update` or `lacode update --check`, When it is run, Then it reports (or installs) the update for this machine and exits non-zero only on a real failure — a missing registry, no cache to update, or a failed install.

---

## Epic G — Context and cost (a maintained map instead of cold exploration)

Every task opens by exploring the repository from scratch. The same directory
layout, the same entry points and the same layering are rediscovered — and
re-paid for — on every run, and nothing written down survives the session that
learned it. LaCode keeps five navigation files plus `vocab.md` at `.lacode/context/` and makes
agents read them before they explore, then keeps them current on its own.

### US-19: Curated map replaces cold exploration
**As a** user, **I want** agents to start from a maintained map of the codebase, **so that** each task spends fewer tokens on re-discovering structure that is already written down.

**Story ID(s) for tests:** US-19
**Acceptance criteria:**
- [ ] Given a config that defines none of LaCode's agents, When the config hook runs, Then a `context` subagent is injected, and it carries no model of its own, because the pool is the only thing that decides which model runs it.
- [ ] Given the injected agent set, When the slot variants are built, Then a hidden `context-<slot>` variant exists for every slot the pool can hand out, so a cartography run borrows shared capacity instead of a dedicated model.
- [ ] Given the shipped agent prompts and the context agent, When they are inspected, Then they carry the standing context-map rule — naming all five map files, checking with `ls` and never the `glob` tool, reading only the file relevant to the task, and starting from the canonical entry points the map lists — because that rule now lives in the repo-level `AGENTS.md` rather than being injected into the user's `instructions` array.
- [ ] Given the injected `context`, When its prompt is inspected, Then it names the five files it owns, requires a short "Start here" list of canonical files per significant subsystem, and forbids file inventories — the map answers "what should I look at first?", never "tell me everything".
- [ ] Given the injected `context` prompt, When it is inspected, Then it also names `.lacode/context/vocab.md` as a bounded dictation vocabulary alongside the five navigation files.

### US-20: The map stays current without being asked
**As a** user, **I want** the map refreshed automatically after a session that edited code, **so that** agents are never misled by stale documentation.

**Story ID(s) for tests:** US-20
**Acceptance criteria:**
- [ ] Given a file inside the project was edited, When the root session next goes idle, Then a `context` session is created and prompted with the edited paths listed, rather than nothing happening.
- [ ] Given `.lacode/context/` does not exist, When the automatic run fires, Then it is told to bootstrap the map; given that the directory exists, Then it is told to make an incremental update.
- [ ] Given an idle event with no pending edit, or one from a subagent session, or one following an edit inside the map itself or inside a build directory, Then no cartographer is spawned.
- [ ] Given an automatic run borrowed a pool slot, When it completes, Then the slot is released and the cartographer session going idle does not spawn a second run.
- [ ] Given an automatic run that changed nothing on disk, When it reports, Then it says the map was not changed rather than reporting success, so a cartographer that was blocked from writing is distinguishable from one that had nothing to do.
- [ ] Given an automatic run that failed, When it reports, Then the paths it was given are queued again, so a failed run does not strand the work.
- [ ] Given a successful automatic map update, When the run completes, Then the cartographer has written `.lacode/context/vocab.md` alongside the five navigation files, and `lacode vocab-rewrite` consumes that file as the active workspace's dictation vocabulary.

### US-21: One writer keeps the map coherent
**As a** user, **I want** exactly one agent allowed to write the map, **so that** concurrent sessions cannot fight over it or produce contradictory versions.

**Story ID(s) for tests:** US-21

Enforcement is split deliberately, and the split matters: **what the permission table enforces** is that `context` can write the map and that *no other agent can*; **what the prompt enforces** is that every other agent knows the map updates automatically, so it does not tell the user the map needs updating. The permission half is the load-bearing one — it holds regardless of what the model decides to do — but it cannot tell an agent how the map stays current, so the instruction is not redundant and is not going away.

**Acceptance criteria:**
- [ ] Given the injected agent set, When every agent's `edit` permission is evaluated against a path inside `.lacode/context/`, Then `context` is the only agent whose winning rule for that path is `allow`, and every agent that may otherwise write files carries a `deny` on both spellings of the map path — so the map is closed to non-cartographers by permission, not only by instruction.
- [ ] Given an agent's `edit` rules are evaluated the way opencode evaluates them, When the narrow map `deny` is declared before a broad `"*": "allow"`, Then the broad rule wins and the agent is reported as a second writer; so the deny is required to be the LAST entry, and the shipped table must be declared in that order.
- [ ] Given the `context` permission rule, When it is evaluated for a normally-rooted project and for a project rooted at `/`, Then both spellings of the map path are allowed, because opencode evaluates file permissions relative to the project root.
- [ ] Given a config whose one-writer rule allows neither spelling, When the writer rule is verified, Then it reports which rules it saw, that the map is not writable, and that both forms are required — instead of leaving a map that silently never updates.
- [ ] Given a config in which a non-cartographer agent would be granted the map, When the writer rule is verified, Then it reports that agent by name together with the rule that wins for it, and the report is silent once the deny is narrowed and placed last.
- [ ] Given an agent other than `context` finishes work, When the standing rule reaches it, Then it is told never to edit the map itself and that the cartographer updates it automatically, so it does not tell the user the map needs updating.
- [ ] Given `edit` is denied for the map, When the same agents read the map, Then reading is unaffected: the rule narrows the `edit` tool only, so the map stays readable by exactly the agents that are told to check it.
- [ ] Given `.lacode/context/vocab.md`, When every agent's `edit` permission is evaluated against it, Then `context` is the only writer allowed by the directory grant and every other file-writing agent is denied, so the dictation vocabulary has the same single writer as the navigation files.

### US-22: On-demand map operations
**As a** user, **I want** `/context-init`, `/context-update` and `/context-review`, **so that** I can bootstrap, refresh, or audit the map whenever I don't trust it.

**Story ID(s) for tests:** US-22
**Acceptance criteria:**
- [ ] Given a config that defines none of LaCode's commands, When the config hook runs, Then `/context-init`, `/context-update` and `/context-review` are injected, each targeting `context` as a subtask.
- [ ] Given an injected command template, When opencode substitutes `$ARGUMENTS`, Then `/context-update` carries the user's focus text in the placeholder's place and the procedure around it is unchanged.
- [ ] Given the three commands have been injected, When their templates are inspected, Then each names the procedure it delegates to (bootstrap, incremental update, or review) and none carries an unsubstituted placeholder other than `/context-update`'s single `$ARGUMENTS`.
- [ ] Given the user's config already defines one of the three commands, When the config hook runs, Then that command is left byte-identical while the other two are still added.
- [ ] Given the commands are injected, When each one's target agent is resolved against the same config object, Then all three resolve to an agent that actually exists there — a command must never point at a missing agent.

### US-55: Context map moved to `.lacode/context`
**As a** maintainer, **I want** the repository context map stored under `.lacode/context` with a single source of truth, **so that** the map path is stable, agent-agnostic, and not mixed with opencode internal files.

**Story ID(s) for tests:** US-55
**Acceptance criteria:**
- [ ] Given the LaCode source, When the context map path is needed, Then all consumers derive it from the `CONTEXT_DIR`/glob constants exported by `src/lib/context-dir.ts` (single source of truth) rather than hardcoded literals.
- [ ] Given the agent permissions and cartographer prompt and commands, When they reference the map directory, Then they use the new `.lacode/context` path (and the corresponding deny/allow globs) consistently.
- [ ] Given the repository source under `src/`, When scanned for the literal `.opencode/context`, Then it does not appear outside `src/lib/context-dir.ts` (including comments in that scan scope), because the guard test enforces this.
- [ ] Given the local repository config, When `.gitignore` is inspected, Then `.lacode/context/` is ignored and the map directory is not synced by `bin/oc-sync` (excluded like the old `.opencode/context` was).
- [ ] Given permission rules in `src/agents.ts` and verified by tests, When evaluated for the map path, Then they use the new globs derived from the single source of truth.
- [ ] Given a pre-rename map exists only at `.opencode/context` and `.lacode/context` is absent, When the context-autoupdate hook installs, Then the map is moved to `.lacode/context` (content preserved) and the legacy directory is gone.
- [ ] Given both `.lacode/context` and `.opencode/context` exist, When the context-autoupdate hook installs, Then the new map is left untouched, the legacy directory is left untouched, and no merge or delete occurs (new wins).
- [ ] Given neither `.lacode/context` nor `.opencode/context` exists, When the context-autoupdate hook installs, Then no directory is created or moved and startup continues normally.
- [ ] Given a legacy map was migrated, When the map is read or the next auto-update decides bootstrap vs update, Then behavior is unchanged because the moved map is seen at `.lacode/context`.
- [ ] Given `.lacode/context/` is absent but `.opencode/context/` exists, When the cartographer bootstraps, Then it is instructed to move the legacy map into `.lacode/context/` and treat the run as an incremental update of the moved map (preserve entries, re-verify against changed files), not a fresh bootstrap.
- [ ] Given `.lacode/context/` is absent but `.opencode/context/` exists, When explore reads the repository context map, Then it reads `.opencode/context/` as the pre-rename fallback and notes the cartographer will move it on its next run.

### US-50: Vocabulary-driven transcript rewrite
**As a** user who dictates with Hex, **I want** my transcript cleaned with my project's vocabulary, **so that** dictation output is corrected for my terms without manual upkeep and without needing Hex on remote hosts.

**Story ID(s) for tests:** US-50
**Acceptance criteria:**
- [ ] Given the VS Code storage with open windows and recent folders, When the workspace map is built, Then it holds one entry per unambiguous display (open windows take precedence over recent duplicates), and duplicate displays are recorded as ambiguous and omitted from the resolvable entries rather than guessed.
- [ ] Given a window title that is unknown or ambiguous, When `lacode vocab-rewrite` resolves it, Then no workspace is guessed and no notification is sent; the rewrite still runs with no project vocabulary, and the result carries the unresolved reason (`unknown-workspace` or `ambiguous-workspace`).
- [ ] Given manual entries in `~/.config/lacode/workspaces.json`, When the map is rebuilt from open windows, Then those manual entries are preserved, clear any ambiguity for their title, and can resolve that title to their workspace.
- [ ] Given a known local workspace, When the vocabulary is loaded, Then terms come from `<root>/.lacode/context/vocab.md` and fall back to the project manifests when that file is absent, empty or malformed.
- [ ] Given a known remote (SSH) workspace, When the vocabulary is loaded, Then terms come from a local stale-while-revalidate cache, a stale or missing cache triggers one background refresh, and the read never blocks on ssh — no Hex binary is needed on the remote host and the transcript never crosses to it.
- [ ] Given the loaded terms, When the rewrite prompt is built, Then it carries the approved cleanup rules and a vocabulary block of `- term` lines that guide correction of misheard technical terms without changing wording otherwise.
- [ ] Given a configured default model, When the rewrite runs, Then the default is tried first with no explicit `--model` flag; on a rate limit or cooldown the command falls back to non-cooling `opencode-go` pool slots in declaration order, skipping any that are cooling. A non-limit failure of the default attempt also falls back to the fallback models.
- [ ] Given any failure — a non-limit error, a timeout, or every model exhausted — When the rewrite runs, Then the original transcript is returned. When the window was unresolved, the unresolved reason is preserved on the result (including on success or failure); no partial or guessed output is emitted.

### US-35: A timeline survives a restart and resumes unfinished work
**As a** user whose opencode process restarts in the middle of a session, **I want** the timeline to remember what it has already summarized and to finish the slice it had not written yet, **so that** a crash or restart never silently loses part of the session's work record.

The cursor and retry state used to live only in memory; a process that stopped between messages and the next idle flush forgot that a slice was pending, and a successful summary that produced no bullet text advanced the cursor only in memory, so a restart could summarize the same slice again. The plugin now writes a small per-session state file next to the JSONL timeline (cursor, pending flag, failure count, next retry time); startup resumes pending work, and a deleted session removes both files.

**Story ID(s) for tests:** US-35
**Acceptance criteria:**
- [ ] Given a session has a pending timeline slice recorded on disk, When the process restarts, Then the timeline resumes and completes that slice without waiting for a new message event.
- [ ] Given a summarization succeeds but produces no bullet text, When the process restarts, Then the advanced cursor is still known and the same transcript slice is not summarized again.
- [ ] Given a session is deleted, When its timeline is removed, Then its durable state file is removed with it.

### US-36: A failed timeline summary retries with backoff
**As a** user whose summarizer call fails transiently, **I want** the timeline to retry on its own with an increasing delay, **so that** a temporary model or network failure does not leave the timeline permanently behind the session.

A failed summarization used to clear the pending flag and never reschedule, so only new session activity could try again. A failure now marks the slice pending, records the next attempt time, and schedules a retry; repeated failures back off exponentially up to a cap, and an idle event during the wait re-arms the timer instead of bypassing it. A successful retry clears the failure count.

**Story ID(s) for tests:** US-36
**Acceptance criteria:**
- [ ] Given a summarization fails transiently, When the retry interval elapses, Then the timeline retries without waiting for new session activity.
- [ ] Given repeated failures, When retries are scheduled, Then the wait grows with each failure up to a configured cap.
- [ ] Given a retry is waiting, When the session goes idle before the backoff window elapses, Then the idle event does not bypass the wait.
- [ ] Given a retry succeeds, When entries are appended, Then the failure count resets to zero and the timeline is no longer pending.

---

## Epic H — Retention (sweeps)

### US-32: Retire old sessions
**As an** opencode user whose session list only ever grows, **I want** a sweep that retires sessions past a retention window together with everything that belongs to them, **so that** the database stays usable and I keep a compact record of what went.

**Story ID(s) for tests:** US-32
**Acceptance criteria:**
- [ ] Given sessions whose `time_created` is older than `--days` (default 30) and whose `time_updated` is older than `--grace-hours` (default 24), When the sweep runs, Then those sessions are retired together with their messages, parts, todos, shares, inputs, context epochs and event rows.
- [ ] Given a session that is old but was touched inside the grace window, When the sweep runs, Then it is left alone, because the grace window is a stop, not a speed.
- [ ] Given an old parent session with a child, When the sweep runs, Then the child is retired together with the parent, so no orphan remains.
- [ ] Given `--directory D`, When the sweep runs, Then only sessions rooted in that directory are selected, and a child in another directory goes with its parent.
- [ ] Given `--limit N`, When the sweep runs, Then at most N top-level sessions (with their descendants) are retired.
- [ ] Given `--dry-run`, When the sweep runs, Then it reports what would go and changes nothing on disk.
- [ ] Given `--no-events`, When the sweep runs, Then the event rows of the retired sessions are kept.
- [ ] Given `--vacuum`, When the sweep runs, Then the database is rewritten afterwards so the freed pages go back to the filesystem.
- [ ] Given sessions are retired, When the sweep completes, Then a compact record (id, title, directory, project, created, updated) is written under the session archive, which is the recovery path.

### US-33: Prune the event log
**As an** opencode user whose `event` table grows without bound, **I want** a sweep that deletes event rows older than a window except those belonging to protected sessions, **so that** the database stops growing while the transcript and sync stay intact.

**Story ID(s) for tests:** US-33
**Acceptance criteria:**
- [ ] Given event rows whose id is older than `--days` (default 7), When the sweep runs, Then those rows are candidates and newer rows are not, because the id carries the row's creation time.
- [ ] Given a session that takes part in session sync (`event_sequence.owner_id` set), When the sweep runs, Then none of its event rows are pruned.
- [ ] Given a session that belongs to a workspace, When the sweep runs, Then none of its event rows are pruned.
- [ ] Given a session touched inside the grace window (`--grace-hours`, default 1), When the sweep runs, Then all of its event rows are kept.
- [ ] Given an event whose session row is gone, When the sweep runs, Then that event is pruned, because it is garbage.
- [ ] Given `--dry-run`, When the sweep runs, Then it reports the counts and deletes nothing, and still writes one JSON line to the run log.
- [ ] Given `--limit N`, When the sweep runs, Then at most N rows are deleted, oldest first, and the remainder is reported for a later run.
- [ ] Given a window longer than the id era, When the sweep runs, Then the window is clamped to the era and the table is not wiped, and the operator is warned.
- [ ] Given candidate rows, When they are deleted, Then deletion happens in chunks and a failure mid-run leaves the rest for a later run.
- [ ] Given `--vacuum` (and not `--dry-run`), When the sweep runs, Then the database is rewritten afterwards.
- [ ] Given the sweep runs, When it completes, Then the `event_sequence` and `session` tables are never changed.
- [ ] Given a run, When it completes, Then one JSON line is appended to `~/.local/share/opencode/lacode/event-prune.jsonl` carrying ts, days, graceHours, cutoff, rows, bytes, aggregates, dryRun and elapsedMs.

## Epic K — Autonomy (YOLO and the ykb agent)

### US-37: YOLO auto-approves filesystem and bash access
**As a** user running a long autonomous task, **I want** YOLO to auto-approve filesystem/directory access and mechanical `bash` commands (including git), **so that** the agent keeps working through routine file and shell access while task spawns, network access and questions still ask me, and an explicit `deny` still protects me.

Permission prompts are the main thing that breaks a long autonomous run, but not every prompt is routine file or shell access. YOLO flips filesystem and bash permission decisions from `ask` to `allow` and answers permission events for those kinds that still reach the bus, while `task`/`webfetch`/`websearch`/`question` keep asking. The state lives in the `yolo` option on the lacode plugin entry in the global `opencode.jsonc`; the TUI writes it and the server reads it on the next decision.

**Story ID(s) for tests:** US-37
**Acceptance criteria:**
- [ ] Given YOLO is on, When a filesystem permission decision is `ask`, Then it becomes `allow` without a prompt, while `deny` and `allow` are unchanged.
- [ ] Given YOLO is on, When a `bash` permission decision is `ask`, Then it becomes `allow` (config and runtime) without a prompt, while `deny` is preserved.
- [ ] Given YOLO is on, When a `task`/`webfetch`/`websearch`/`question` permission would ask, Then it still asks the user.
- [ ] Given `applyYoloPermissions` runs, Then it upgrades only YOLO keys (filesystem + bash) at config load and leaves a top-level scalar `permission: "ask"` unchanged.
- [ ] Given a permission event still reaches the bus, Then it is answered `once` only when its kind is filesystem or bash.
- [ ] Given the TUI, Then `/yolo` toggles it and `/modes` reports only YOLO; docs name `/yolo`.
- [ ] Given `/ykb`, Then it no longer exists (that is US-38).

### US-38: The ykb agent runs unattended without asking
**As a** user who wants a task to run while I am away, **I want** a `ykb` primary agent that never asks questions and proceeds with its own judgement, **so that** unattended work completes or reports blockers instead of waiting for me.

YKB is now a per-session primary agent rather than a global mode. It is a visible, non-pooled `build` variant with `question: "deny"`, so it never asks the user questions; like every spawner it may spawn only the bare pooled bases (`explore`/`implement`). Its prompt tells it to decide, keep going to completion, and report judgement calls and unverified work.

**Story ID(s) for tests:** US-38
**Acceptance criteria:**
- [ ] Given the injected agent set, Then a visible non-pooled primary `ykb` exists, a `build` variant with `mode: "primary"`, description, prompt, permission and temperature.
- [ ] Given the `ykb` permission block, Then `question` is `deny` (so it cannot ask the user questions), and `task` allows only the pooled bases (`"*": "deny"`, `explore*`/`implement*` allowed).
- [ ] Given the `ykb` prompt, Then it tells the agent to never ask/wait, to make the call it judges best, to keep going to completion, and to report judgement calls and unverified work; the description mentions unattended runs.
- [ ] Given the old global mode, Then the `ykb` plugin option, `/ykb` command, question auto-answer handler and YKB instruction injection are gone, and docs no longer advertise `/ykb` as a command.

### US-42: Prompt critique is opt-in and reaches only primary, review, and planner agents
**As a** user who wants the agent to challenge my request against the standards, **I want** an opt-in `promptCritique` option that prepends a fixed critique instruction only to primary, review, and planner agents, **so that** the agent names materially better alternatives with their trade-offs and warns me when my prompt conflicts with conventions, accepted practice, or the project's standards.

The option defaults to off, so upgrading changes nothing. When it is on, the instruction is prepended to `build`, `plan`, `review`, and any `basic`/`expert` agent present. Subagents (`explore`, `implement`, `context`), the hidden `instructions` writer, and pooled variants are left untouched. The prefix carries a marker and is idempotent, so a reload never duplicates it. The instruction is advisory: the agent may name materially better alternatives and warn about conflicts, but it must still carry out the request unless the user changes their mind.

**Story ID(s) for tests:** US-42
**Acceptance criteria:**
- [ ] Given the option is absent or `false`, When the config hook runs, Then no agent prompt contains the critique marker.
- [ ] Given `promptCritique: true`, When the config hook runs, Then `build`, `plan`, and `review` prompts start with the critique instruction and still contain their original text.
- [ ] Given `promptCritique: true` and user-defined `basic`/`expert` agents, When the config hook runs, Then their prompts are prefixed too.
- [ ] Given `promptCritique: true`, When the config hook runs, Then `explore`, `implement`, `context`, `instructions`, and pooled variant prompts do not contain the marker.
- [ ] Given the config hook runs twice with the option on, Then the instruction appears exactly once in each prefixed prompt.
- [ ] Given the README and `docs/PROMPT-CRITIQUE.md`, Then the option, its default, the affected agents, and the beta status are documented.

### US-43: A local notification is delivered on Windows through a PowerShell toast
**As a** user on Windows, **I want** local notifications delivered through a PowerShell toast, **so that** session outcomes reach me on the desktop without depending on Linux-only notification tools.

**Story ID(s) for tests:** US-43
**Acceptance criteria:**
- [ ] Given `win32` with `powershell.exe` present, When the adapter chain selects a notification channel, Then it selects `powershell-toast` before the `notify-send` fallback.
- [ ] Given a Windows toast is sent, When the adapter builds the notification, Then title and body are written to a temp XML file and never appear in process argv.
- [ ] Given a Windows toast is delivered, When the user sees it, Then it is non-actionable, cannot be closed from this side, and self-expires; critical uses `duration="long"`.
- [ ] Given Windows sound playback, When a notification sound is requested, Then it uses `powershell-sound` (`System.Media.SoundPlayer`, `SystemSounds` fallback).
- [ ] Given `LACODE_NOTIFY_ADAPTER` can force or mute selection, When PowerShell is missing, Then selection degrades to `notify-send` then `none` without throwing.
- [ ] Given `lacode doctor` reports notification diagnostics, When it runs on Windows, Then it reports the selected adapter, chain, capabilities, sound, and state dir.

### US-44: Web access is available only with explicit user permission
**As a** user, **I want** web tools enabled but gated by explicit per-request permission, **so that** agents can fetch current information when I ask them to without reaching the web implicitly.

The same gate covers browser automation: every injected agent prompt carries a soft instruction never to use `playwright_browser_*` without explicit per-request permission, and never as a substitute for file or system access. It is guidance, not a permission grant; a user-defined prompt that replaces a LaCode agent does not inherit it.

**Story ID(s) for tests:** US-44
**Acceptance criteria:**
- [ ] Given the injected agent configs for `build`, `plan`, `explore`, `implement`, and `instructions`, When their permissions are inspected, Then `webfetch` and `websearch` are `allow`.
- [ ] Given the build agent prompt body, When it is inspected, Then it states web access is available only with explicit user permission for the current request and does not claim web access is denied or cannot be used.
- [ ] Given any injected agent prompt, When it is inspected, Then it carries the browser-automation soft rule: `playwright_browser_*` is never implied, requires explicit per-request permission, and is never a substitute for file or system access.
- [ ] Given `.lacode/prompts/build.txt`, When it is inspected, Then it states web access is available only with explicit user permission for the current request, and carries the same browser-automation soft rule.
- [ ] Given the injected agent configs for `build` and `plan`, When their permissions are inspected, Then `read`, `glob`, `grep`, and `list` remain `deny`.

### US-45: CLI presentation keeps machine output clean
**As a** user and script consumer, **I want** CLI presentation to be human-friendly in terminals while keeping machine-consumed output parseable, **so that** progress and color do not corrupt piped results, JSON, or pool text.

CLI display helpers add color, symbols, progress bars, and humanized units for interactive use, but automation depends on stable stdout contracts. Piped output must not contain ANSI escapes, `NO_COLOR` must suppress color, `FORCE_COLOR` may opt in, progress/headings belong on stderr, and machine modes like `--json`/`--print` must keep stdout pure.

**Story ID(s) for tests:** US-45
**Acceptance criteria:**
- [ ] Given CLI help is run with piped stdio (non-TTY), When `node scripts/score-models.mjs --help` and `node scripts/refresh-pool.mjs --help` emit output, Then stdout+stderr contain no ANSI escape codes.
- [ ] Given `NO_COLOR=1`, When CLI display colors text, Then color is suppressed even if `FORCE_COLOR` is also present.
- [ ] Given `FORCE_COLOR=1`, When CLI display colors text, Then ANSI color escapes are emitted.
- [ ] Given a progress display updates and completes, When it renders, Then progress and completion headings go to stderr and stdout remains empty.
- [ ] Given `refresh-pool --print --from-scores` is run against a valid scores fixture, When it reports the proposed pool, Then stdout contains only pool text/slot lines and any human heading such as `Refreshing pool` or `Writing pool` appears on stderr.
- [ ] Given `provider-status --json` runs, When it succeeds, Then stdout is valid JSON; if the network path is genuinely required and unavailable, the test may skip with a clear reason instead of asserting failure.
- [ ] Given `context-map-fixture small --json` runs, When it succeeds, Then stdout is valid JSON and styled headings are absent from stdout; if a TS loader is genuinely required and unavailable, the test may skip with a clear reason.

### US-46: Subagents are time-boxed and batch their work
**As a** user running long explorations, **I want** subagents to work in coherent batches and return partial results, **so that** a task that outgrows its slot produces something instead of being killed with nothing.

The time box is advisory guidance, not enforcement: the hard bounds are the stall rule and the absolute ceiling (US-8). A subagent that returns a batch can be resumed by the parent via `task_id` with its context intact, so stopping early does not lose work.

**Story ID(s) for tests:** US-46
**Acceptance criteria:**
- [ ] Given every injected subagent prompt (`explore`, `implement`, `context`, and their pool variants), When inspected, Then it carries the child time-box rule exactly once.
- [ ] Given every injected primary prompt (`build`, `plan`), When inspected, Then it carries the parent time-box rule exactly once and not the child rule.
- [ ] Given `buildAgentSet()` is called repeatedly, When the prompts are inspected, Then the rule is not duplicated, it follows the browser and cost rules, and the source `AGENTS` tree is unchanged.

---

## Epic J — Review process

### US-49: A process-only review organizer for large changes
**As a** person reviewing a large mixed change, **I want** a primary review agent that groups the unapproved files into features, walks me through them one at a time, and can fix what I explicitly ask it to fix, **so that** I can review and repair in one session while approval is exactly what I stage, the agent stages only on explicit user request/approval (soft-prohibited), one feature at a time — only the current open feature — and dequeues the next feature for review.

**Story ID(s) for tests:** US-49
**Acceptance criteria:**
- [ ] Given the injected agent set, When the `review` agent is inspected, Then it is a visible non-pooled primary agent with no model and no `tools`.
- [ ] Given the `review` agent's `edit` permission, When it is inspected, Then it allows ordinary files (source, tests, docs) and denies the context map (both `.lacode/context/**` and `*/.lacode/context/**`, plus the legacy `.opencode/context/**` spellings) and `AGENTS.md` (both spellings), with those narrow denies declared LAST.
- [ ] Given a finding, When I explicitly ask for a fix, Then the agent makes the minimal edit for exactly the named findings, shows the new `git diff -- <paths>` and the updated findings, and leaves the fix unstaged and unapproved, to be re-reviewed and approved only when the user stages it; it makes no unrequested change.
- [ ] Given staged and unstaged files, When the agent reports approval, Then it reads the index and reports staged files as approved and everything else as not approved, it does not ask whether pre-staged files count as approved, and it does not stage without explicit user request/approval.
- [ ] Given an active review, When the agent responds, Then it automatically updates the session todo list with the current plan and ends the response with a single `Next step:` line.
- [ ] Given the `review` agent's `bash` permission, When it is inspected, Then the table allows only the listed read-only commands and asks for `git add` (soft-prohibited; staging happens only with explicit user approval); it asks for other commands including commit/push/reset/checkout/stash/clean and unlisted commands (including `git diff > f`, `git diff --output=f`, `sort -o f`, `uniq a b`); the prompt's `comm`/`printf` coverage check is allowed (neither denied nor asked).
- [ ] Given the `review` agent's `task` permission, When it is inspected, Then it allows only pooled bases (`"*": "deny"`, `explore*`/`implement*` allowed; internal paid variants are appended as `allow` by the pool because they are cash-budget-gated).
- [ ] Given the full shipped agent set including `review`, When `verifyWriterRule` runs for any project root, Then no agent is a second writer.
- [ ] Given the user tells the agent to stage, When it stages, Then it stages only the current open feature's files — never more than one feature at once and never a feature ahead — and dequeues (pops) the next feature from the remaining features for review.
- [ ] Given a user-defined `review` agent, When the config hook injects the rest of the set, Then the user's `review` is kept byte-identical (US-16).
- [ ] Given `enabled:false`, When the config hook runs, Then no `review` agent is injected (US-17).

---

### US-56: A silent, instruction-driven cartographer for agents without subagents
**As a** contributor whose agent has no LaCode hook and no subagents (Codex, Copilot, Antigravity, generic markdown), **I want** the primary agent itself to maintain the shared context map in the background, driven purely by rendered instructions, **so that** the map stays current on every host instead of promising a cartographer that nothing can trigger.

**Story ID(s) for tests:** US-56
**Acceptance criteria:**
- [ ] Given a `subagents:false` render target, When its instructions are composed, Then a first-person Map maintenance section tells the reader it maintains `.lacode/context/` itself, silently, after tasks that change files, and points to the embedded `context` role for the procedures instead of restating them.
- [ ] Given a `subagents:false` render target, When its instructions are inspected, Then they no longer claim the cartographer updates the map automatically and no longer forbid editing the map in the top-level Map maintenance section.
- [ ] Given the Claude Code target (subagents, no hook), When its instructions are composed, Then the reader is told to delegate the update to the `lacode-context` subagent after tasks that change files, and not to edit the map directly.
- [ ] Given the OpenCode plugin, When the change lands, Then the hook and the `context` subagent are unchanged in behavior — only the map path and instruction wording change.
- [ ] Given the cartographer procedures, When the portable section is rendered, Then the entry schema, budgets, lifecycle, and pointer rules come from the single `CARTOGRAPHER_PROMPT` source embedded as the `context` role, so the portable text cannot drift.
- [ ] Given a legacy `.opencode/context/` map, When a portable agent first maintains the map, Then it moves the legacy files per the migration rule instead of bootstrapping a fresh map.

## Coverage

Every story below has at least one behavioural test. The story suites live in
`tests/stories/`, and the root-level suites `tests/*-test.mjs` are scanned too
(US-32, US-33), so `tests/stories/coverage.test.mjs` enforces coverage in both
directions:
it fails if a story here has no test, and it fails if a test names a story this
document does not define. The acceptance criteria above are unchanged; only this
table was filled in.

| Story | Epic | Test file |
| --- | --- | --- |
| US-1 | A | `tests/stories/a-cost-control.test.mjs` |
| US-2 | A | `tests/stories/a-cost-control.test.mjs` |
| US-3 | A | `tests/stories/a-cost-control.test.mjs` (harness: `tests/benchmark/run.mjs`) |
| US-23 | A | `tests/stories/a-cost-control.test.mjs` |
| US-4 | B | `tests/stories/b-provider-resilience.test.mjs`, `tests/pool-limits-test.mjs` |
| US-5 | B | `tests/stories/b-slot-fill.test.mjs`, `tests/stories/b-provider-resilience.test.mjs`, `tests/pool-test.mjs`, `tests/pool-models-test.mjs` |
| US-6 | B | `tests/stories/b-provider-resilience.test.mjs`, `tests/stories/b-slot-fill.test.mjs` |
| US-60 | B | `tests/stories/b-pool-cli-view.test.mjs` |
| US-7 | B | `tests/stories/b-provider-resilience.test.mjs`, `tests/pool-models-test.mjs` |
| US-28 | B | `tests/stories/i-omniroute.test.mjs` |
| US-31 | B | `tests/stories/b-provider-resilience.test.mjs`, `tests/stories/c-hang-recovery.test.mjs` |
| US-39 | B | `tests/stories/l-pool-refresh.test.mjs` |
| US-40 | B | `tests/stories/l-pool-refresh.test.mjs`, `tests/refresh-pool-test.mjs`, `tests/provider-status-test.mjs` |
| US-41 | B | `tests/stories/l-pool-refresh.test.mjs`, `tests/pool-selection-test.mjs`, `tests/refresh-pool-test.mjs`, `tests/pool-shared-test.mjs`, `tests/provider-status-test.mjs` |
| US-51 | B | `tests/pool-cross-protocol-test.mjs` |
| US-52 | B | `tests/pool-standby-test.mjs` |
| US-53 | B | `tests/stories/l-pool-refresh.test.mjs` |
| US-54 | B | `tests/pool-standby-test.mjs` |
| US-8 | C | `tests/stories/c-hang-recovery.test.mjs`, `tests/pool-hang-test.mjs` |
| US-9 | C | `tests/stories/c-hang-recovery.test.mjs`, `tests/pool-hang-test.mjs`, `tests/pool-shared-test.mjs` |
| US-10 | C | `tests/stories/c-hang-recovery.test.mjs`, `tests/pool-hang-test.mjs`, `tests/pool-timer-test.mjs` |
| US-11 | D | `tests/stories/d-notifications.test.mjs`, `tests/notify-test.mjs` |
| US-12 | D | `tests/stories/d-notifications.test.mjs`, `tests/notify-test.mjs` |
| US-25 | D | `tests/stories/d-notifications.test.mjs` |
| US-29 | D | `tests/stories/d-notifications.test.mjs` |
| US-30 | D | `tests/stories/d-notifications.test.mjs`, `tests/stories/e-remote-ssh.test.mjs`, `tests/oc-test.mjs` |
| US-34 | D | `tests/pool-models-test.mjs`, `tests/pool-recheck-test.mjs` |
| US-13 | E | `tests/stories/e-remote-ssh.test.mjs`, `tests/notify-test.mjs`, `tests/oc-test.mjs` |
| US-14 | E | `tests/stories/e-remote-ssh.test.mjs`, `tests/oc-test.mjs` |
| US-18 | E | `tests/stories/e-remote-ssh.test.mjs`, `tests/oc-test.mjs` |
| US-26 | E | `tests/stories/e-remote-ssh.test.mjs`, `tests/oc-test.mjs` |
| US-15 | F | `tests/stories/f-adoption-safety.test.mjs` |
| US-16 | F | `tests/stories/f-adoption-safety.test.mjs` |
| US-17 | F | `tests/stories/f-adoption-safety.test.mjs` |
| US-24 | F | `tests/stories/f-adoption-safety.test.mjs` |
| US-27 | F | `tests/stories/h-self-update.test.mjs` |
| US-19 | G | `tests/stories/g-context-management.test.mjs` |
| US-20 | G | `tests/stories/g-context-management.test.mjs` |
| US-21 | G | `tests/stories/g-context-management.test.mjs`, `tests/permission-test.mjs` |
| US-22 | G | `tests/stories/g-context-management.test.mjs` |
| US-56 | G | `tests/stories/g-context-portability.test.mjs` |
| US-50 | G | `tests/stories/p-vocab-rewrite.test.mjs`, `tests/workspace-map-test.mjs`, `tests/vocab-cache-test.mjs`, `tests/rewrite-prompt-test.mjs`, `tests/opencode-run-test.mjs`, `tests/model-fallback-test.mjs`, `tests/vocab-rewrite-test.mjs`, `tests/workspaces-cli-test.mjs` |
| US-55 | G | `tests/stories/g-context-management.test.mjs` |
| US-35 | G | `tests/stories/j-timeline-reliability.test.mjs` |
| US-36 | G | `tests/stories/j-timeline-reliability.test.mjs` |
| US-32 | H | `tests/retire-old-sessions-test.mjs` |
| US-33 | H | `tests/prune-old-events-test.mjs` |
| US-37 | K | `tests/stories/k-autonomy-modes.test.mjs` |
| US-38 | K | `tests/stories/k-autonomy-modes.test.mjs` |
| US-42 | M | `tests/stories/m-prompt-critique.test.mjs` |
| US-43 | D | `tests/notify-adapter-test.mjs` |
| US-44 | A | `tests/stories/n-web-access.test.mjs` |
| US-45 | O | `tests/stories/o-cli-display.test.mjs` |
| US-49 | J | `tests/stories/j-review-process.test.mjs` |

The root-level suites under `tests/` are unit-style; the `tests/stories/` suites are
the behavioural layer, written one epic per file with every test name carrying
its story id. Run everything with `npm test`.

51/51 stories covered by 500 test case(s); thinnest story has 1.
No story is untested. The scan covers the `tests/stories/` suites and the root-level
`tests/*-test.mjs` suites.