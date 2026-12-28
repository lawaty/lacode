# Source report: Opencode quota-burn investigation & fix-design report (for consultant critique)

## 0) Scope / evidence (read-only)

- **Hosts audited:** local `/home/lawaty` (this machine), `Cartyssey` (root@5.78.205.78:2222, `/home/stg.cartyssey.com/public_html`), `DroLeZ` (root@162.55.215.28:2222, `/home/TyteRide`). SSH was non-interactive, read-only; remote DB opened `sqlite3 ... mode=ro` via python3.
- **Data sources:** `~/.local/share/opencode/opencode.db` (`session`/`message`/`part`; `message.data` JSON holds role/agent/providerID/modelID/cost/tokens/finish/error/time) on each host; `~/.local/share/opencode/agent-pool/{failures.jsonl,pauses.jsonl,limit.*}`; `~/.local/share/opencode/log/opencode.log`; `~/.config/opencode/opencode.jsonc`; `~/.config/lacode/pool.txt`; lacode plugin source `/home/lawaty/Projects/lacode/src/*` (working tree, dirty vs HEAD `ccd670f`); `~/.cache/opencode/models.json` for list prices.
- **Context map:** `.lacode/context/` checked first (`ls -a`). Explorers consulted **`workflows.md`** (pooled spawn / no-failover for `basic`/`expert` / rate-limit & reaper / cartographer lifecycle / deploy) plus `architecture.md`, `conventions.md`, `decisions.md` for the code-path blueprint. Source was trusted over the map on conflict.
- **Who found what:** *Local spend audit* explorer — local DB totals, per-session/day ranking, model split. *Remote audit* explorer — Cartyssey/DroLeZ access, totals, top sessions, loop shape, live processes. *oc-sync* explorer — config drift / sync mechanism. *Forensic* explorer — $34.71 cost decomposition + loop-session traces (DB/parts). *Plugin-guards* explorer — pool/budget/reaper/claim/hook code paths. *Cartyssey-loop cause* explorer — failures.jsonl/pauses.jsonl + opencode.log + DB proof for the expert retry loop. *Hard-cap blueprint* explorer — event/hook/watchdog insertion points. (A second blueprint attempt hit the same live pool-cooling failure mode described below.)
- **Live reproduction during investigation:** my own pooled `task` spawns were cancelled by LaCode with `no slots to route to: 13-14 slot(s) cooling` and `Task Cancelled by LaCode: unexpected failure — no cause was recorded for this task … rate limited after 1s; claim released` — the same signature seen in the $34.71 incident.

## 1) The “$17 in ~2 days” question — reconciliation

DB-recorded list-price cost (Dec 23–25, local time EET for local / UTC for servers; Dec 25 was still accruing during audit):

| Host | Dec 23 | Dec 24 | Dec 25 | Total (recorded) | #1 session share |
|---|---:|---:|---:|---:|---:|
| Cartyssey | $0.00 | $14.40 | $23.41 | **$37.80** | $34.71 (92%) |
| DroLeZ | $0.00 | $4.03 | $3.51 | **$7.54** | $7.31 (97%) |
| Local (this machine) | $0.24 | $6.39 | $1.85 | **$8.49** | $7.43 root-tree (87%) |
| **Combined** | $0.24 | $24.82 | $28.77 | **$53.83** | 93% in 2 sessions |

**Why this ≠ $17:** `message.data.cost` is opencode’s list-price estimate, not the provider’s billed/quota figure. Also locally ~400M tokens ran on $0-snapshot “contributor/free” models (beam 230M, iceman 44M, flint 46M, muse-ember 13.8M, etc.) which the DB prices at $0 but a provider console may count against quota at nominal value. Dec 23 was ~$0 everywhere. The *dominant actors* are the same regardless of lens: one Cartyssey expert session + one DroLeZ implement loop, with a smaller local expert cluster.

## 2) Top offending sessions (confirmed)

| Rank | Host | Session | Agent / model | Recorded $ | Shape |
|---:|---|---|---|---:|---:|
| 1 | Cartyssey | `ses_d57f8d385…` “design greenfield graded subsystem doc (@expert subagent)”, parent `ses_d60dde1d…`, dir `/home/stg.cartyssey.com/public_html` | `expert` / `opencode-go/glm-5.3` (pinned) | **$34.7144** (24th $11.69, 25th $23.02) | 269 assistant turns, 278 msgs, 168 `task` + 102 `pool_recheck` + 4 `pool_status`; 54 child sessions; ran 2026-12-24 12:29Z → 2026-12-25 13:39Z (weekly-limit error). |
| 2 | DroLeZ | `ses_d57f124e…` “API T06 route matrix split (@implement subagent)”, parent `ses_d65379bb…` (`/home/TyteRide`) | `implement` / `opencode-go/hy4-flash` (paid lastresort pool) | **$7.3125** | 6,130 msgs / 6,128 assistant turns, 6,109 `bash`, 2 edits, 1 write; ~20h; ended `MessageAbortedError`. |
| 3 | Local | root `ses_d57d0182…` “New session 2026-12-24…” (74-session tree) | `build` + `expert` children / glm-5.3 | **$7.43** (tree) | includes `ses_d5681ac0…` $2.93, `ses_d575fd1a…` $0.86, `ses_d562a763…` $0.35 (all `expert`/glm-5.3). |
| 4 | Cartyssey | `ses_d57bd2d7…` “Complete Stage 4 journey controls” | `implement` / `opencode-go/hy4-flash` | **$0.4686** | 895 assistant turns, 883 `bash`, 0 edits/writes, 4h12m; ended `MessageAbortedError`. |
| 5 | Local | `ses_d56293d4…` (grandchild) | `explore` / `hy4-flash` | $0.9955 | 269.5M cache-read in 1,338 steps / 2 user turns (token-dominant, not a $ loop). |

## 3) Root cause A — the $7.31 / $0.47 implement loops (identical-action loops)

**DroLeZ `ses_d57f124e…` (confirmed):** real work finished in first ~3 min (1 write, 2 edits, tests became PASS). Then:
- phase 2: `git status --porcelain=v2 -uall | grep "MeCompanyTest"` ×1,337 (identical / alternating-empty result).
- resume after pause: prompt “Continue task T06… finish the test side…”; phase 3 (15:23Z Dec 24 → 08:36Z Dec 25) perfectly alternated two commands ×2,364/×2,363: `php artisan test --filter=CompanyRouteMatrixTest 2>&1 | grep -E "at tests/"` → `(no output)` every time, and `… | tail -8` → `PASS 3 passed (21 assertions)` every time. **No edits after 12:39:48Z; no assistant text/reasoning; output never changed**; median gap 11.5s. Ended only by manual abort.

**Cartyssey `ses_d57bd2d7…` (confirmed):** after 2 min exploration, one command repeated ×868 for 4h12m: `node --test tests/dashboard/test/*.test.mjs 2>&1 | grep -E "^not ok|^# (tests|pass|fail|duration)"`. 0 edits/writes. Output flapped (1 flaky SSE test: 680× fail / 188× pass) but the agent never changed code — just re-rolled.

**Cost mechanics:** hy4-flash list $0.07/$0.281/$0.003 per 1M (in/out/cache-read). DroLeZ = $0.7016 in + $0.0766 out + **$6.5342 cache-read (89%)** = $7.3125 (~$0.0012/turn). Cartyssey = $0.4686 on the same pattern.

**Why nothing stopped it (code-verified):**
- The reaper (`condemnReason` in `src/lib/pool.ts`) condemns `overran` (>30 min), `hung` (>5m age + 3m silence, suspended while a tool runs), `stalled` (>5m + 10m no progress). A loop that completes a tool call every ~11s continuously resets `activity` and `progress` → **never hung/stalled**, only the 30-min wall applies — and that kills one claim while the parent/flow can reacquire/resume a fresh 30-min window. After 3 failed abort verifications the reaper releases the claim and leaves the session untracked.
- No step counter, no repetition detector, no per-session tool/call ceiling anywhere in plugin or config (`maxSteps`/`doom_loop` unset on every agent; no budget/cost config in opencode). `TIME_BOX_*` rules in prompts are advisory only.
- These were pool claims (so the reaper *could* see them) — but “busy + progressing” defeated it.

## 4) Root cause B — the $34.71 expert loop (identical-failure / retry-resume loop)

**Not a bash loop.** It was a `task → (child fails in ~0.5s) → pool_recheck → resume same child → fail → …` loop.

### B1. Trigger — real provider quota refusal (high confidence)
- Cartyssey `opencode.log` (verbatim sequence, 2026-12-25 ~13:34:11Z): routed to `opencode-go/iceman-contributor-free` (slot 1) but resumed session actually streamed on `opencode-go/beam-contributor` → stream error `AI_APICallError: Rate limit exceeded. Please try again later.` (~0.5s) → opencode `cancel` → plugin `failOver()` aborted the session.
- Pool state: `beam-contributor` 53 strikes; `iceman-contributor-free`, `hy4-flash`, `muse-ember-1.1` all `account_rate_limit` (same opencode-go account; the 2 paid lastresort slots share it). `pool.txt` had 10 primary / 9 standby / 2 paid-lastresort. `probeMs: 0` on server (no background probe). The 90 failures: median ~2079 ms elapsed in `failures.jsonl` = ~0.5s real death + 1.5s fallback timer (artifact).
- Child DB evidence (`ses_d52dee81…`, “Write characterization tests 7-9”, paused 51×): late assistant messages `finish=None`, tokens all zero, ~600ms created→completed, no parts, no error field. 50 task completions / 118 errors total (90 “unexpected failure — no cause was recorded”, ~17 rate-limited cancellations, ~11 “no slots to route to…”).

### B2. Plugin attribution/recording hole made the failure “unknown” (high confidence — code + evidence)
- `failures.jsonl`: 90 expert records, all `reason="cancelled without recorded cause"`, `source="pool"`, `detail="callID=…; raw=Task cancelled"`. `pauses.jsonl`: 110 records (103 `cause=unknown`, 7 `rate-limit`, 106 resumed).
- Cause: (1) a **resumed** child reuses an existing session so no pool claim is ever bound to it (`session.created` binding doesn’t fire; claim tracks the routed slot/model, session actually runs the original pinned model) → `claimFor(childID)` undefined. (2) the **no-claim `failOver` branch aborts without calling `noteAbort`** (owned path does; no-claim does not) and the limit path didn’t record an observed error for that branch → when the cancelled task part arrived there was no abort report, part was parked, 1.5s fallback fired and filed “no cause”. (3) fresh-spawn early parts also showed `unknown` under a rate-limit header (race between abort and 1.5s fallback) — mechanism probable, exact interleaving medium-confidence.
- Net effect: the expert was told “unexpected failure — no cause was recorded” for what was, repeatedly, a plain quota refusal.

### B3. Why it never broke out (high confidence)
- **Prompt (server, live/inlined, old):** “If the pool cannot serve a spawn — every slot cooling or exhausted, or repeated failures — spawn the same base again rather than switching names. A cooling slot is transient and a retry costs nothing. … do NOT fall back to … investigat[ing] yourself.” No retry cap. (Current repo `plan.txt`/agents say “retry … once” — but servers never received it; oc-sync drift, see §6.)
- **Pause receipt** (`formatPauseReceipt`) told it: “(a) resume this child by calling the task tool with task_id=\"…\" (its full context is intact), or (b) start a fresh sub-agent from the handoff… Do not discard this state or restart from scratch.” It followed (a) 51×, adding its own “Continue: you were interrupted repeatedly mid-task…” (model-generated). `markResumed` stamps the ledger but there is **no attempt counter / circuit breaker**.
- **`pool_recheck` re-armed the trap:** 102 calls (always `{}`); it probes benched models with a one-word prompt and on answer **clears cooldown** — which re-enabled routing on the same exhausted opencode-go account while the resumed child stayed pinned to still-limited `beam-contributor`. Tool desc + old no-route messages invited “retry / run pool_recheck”. Last 100 calls = 50× `task`↔`pool_recheck`. (Note: `pool_recheck` is deregistered from the public tool registry in the current dirty working tree — but the incident ran on the deployed/HEAD-era behavior and the server still carries old config/prompt.)
- **No legal alternative:** `expert` has read/glob/grep/list/edit/bash denied; deliverable was the delegated ask; “continue with the rest of the plan” was impossible.

### B4. Why it cost $34.71 (numbers)
List price glm-5.3: $1.40/M input, $4.40/M output, $0.26/M cache-read (reasoning billed as output). Sum matches recorded cost to $0.0000:

| Component | Tokens | $ |
|---|---:|---:|
| input | 5,488,103 | $7.6833 |
| output | 183,924 | $0.8093 |
| reasoning (output-priced) | 152,998 | $0.6732 |
| cache-read | 98,263,754 | **$25.5486** (73.6%) |
| cache-write | 0 | $0 |
| **Total** | | **$34.7144** |

- Context grew monotonically (no compaction, `time_compacting=null`, no compaction parts): ~13.6K → 215K (3h) → >300K at 15:42Z Dec 24 → median 421K, max 543K. 15 cache-miss turns (cache-read <5k, often 50) cost **$6.68** alone (4.53M input re-billed at $1.40/M) — some followed >5min gaps / user follow-ups, others happened seconds apart in the final loop (cache dropped sporadically). 247 high-cache turns cost $26.90 (97.9M cache-read).
- Hourly spikes = turn rate × huge context: Dec 24 15:00Z $6.00 (65 turns), Dec 25 12:00Z $10.55 (71), 13:00Z $6.49 (43). Top single turn $0.7508 (535K input, cache-read 256). 74% of dollars was re-reading accumulated context.
- The 56 child sessions themselves cost ~$0–0.28 each (mostly free models); the burn is the expert parent’s own context.

### B5. Attribution summary

| Claim | Verdict | Confidence |
|---|---|---|
| opencode-go account quota refused children (~0.5s) | Provider/pool-state trigger | very high (log + 53-strike limit file + DB zero-token msgs) |
| Resume/no-claim path misfiled cause as unknown; routed-vs-actual model mismatch | Plugin bug | high (code path + log/DB) |
| Expert looped (no cap, retry-forever prompt, resume receipt, recheck re-armed, no legal alternative) | Prompt + receipt + missing circuit breaker + model behaviour | high |
| Reaper/preflight/probe killed children | Refuted | high (timings; reaper is minutes-scale; probe was off/separate) |
| Exact owned-path early-race interleaving; whether opencode would have recovered without plugin abort | Unproven | medium / counterfactual |

## 5) Why the “10¢/h paid cap” didn’t cap (and what it actually is)

- Config: `paidReserve: 5` (per lastresort slot) × 2 lastresort slots (`opencode-go/hy4-flash`, `opencode-go/muse-ember-1.1`, marked `lastresort` in pool) = **10¢/hour nominal admission budget**.
- **Pre-spawn gate only** (`tool.execute.before`): if `paidSpent + inFlightPaid*perSlot >= budget` → refuse spawn. No mid-run check. Running spawn carries a flat 5¢ in-flight placeholder.
- **Post-hoc charge only** (`tool.execute.after`): reads child messages, computes cost, records to `paid-spend.<pid>.json`. **Cancelled/aborted spawns never reach `tool.execute.after`** and the cancelled-part path does not charge → the $7.31 loop was never charged (no `paid-spend.*` file present on DroLeZ/Cartyssey). A completed long spawn would also be charged unclamped after the fact.
- **Hourly window resets** (fixed window anchored at first spend; expired record reads 0) → budget re-opens each hour; a single 20h spawn is never re-gated.
- **Pinned agents (`expert`, `basic`) bypass the pool/budget entirely** (no claim, no gate, no charge) — by design (separate pin in config).
- Therefore 10¢/h bounds *admission of new paid-fallback spawns*, not spend of a running/looping/cancelled spawn. This explains $7.31 precisely; it is not “the cap was broken”, it is “the cap is not a spend cap”.

## 6) Config / environment findings relevant to “make it not happen again”

- **Server drift (material):** local config has `task.expert: "ask"` (build/plan/basic), `probeMs: 900000`, `hex` enabled, file-based prompts. Both servers have `task.expert: "allow"` (and basic allow) for build/plan, `probeMs: 0`, no `hex`, inlined/older prompts (`.opencode/context` refs) — so Cartyssey’s $34.71 expert spawned with **no approval gate**.
- **Why drift persists (oc-sync bug):** `~/bin/oc-sync` (manual; also runs in `postpublish`) prepares the transformed config (inlines prompts, rewrites plugin spec) but rsyncs it to `~/.config/opencode/` as a *directory* (`bin/oc-sync:1562`) → lands as `oc-sync-opencode.XXXXXX.jsonc` temp (33 Cartyssey / 26 DroLeZ) and never overwrites live `opencode.jsonc`. `scripts/sync-hosts.mjs` (runs first in postpublish) preserves server config by design (only normalizes plugin entry/options). So neither writer overwrites live server agent/permission config. Direct server edits stick today but would be overwritten if the rsync-dest bug is fixed. Live server config is therefore old manual drift (predates probeMs/hex), not a transform rule.
- **No native loop/cost guardrails configured:** no agent defines `maxSteps` (opencode supports it, schema name `maxSteps`/`steps`) and no `doom_loop` permission set; no opencode spend/budget/quota config exists. `doom_loop` defaults to `ask` per agent.
- **Plugin guards that exist:** only the hang/stall/overran reaper over *pooled claims* (30s sweep) + pre-spawn paid gate + post-hoc charge + cooldown/strike/quarantine + preflight probe. No step/tool/repetition counter, no per-parent churn limiter, no mid-run cost meter, no pinned-session tracking.
- **Paid model pins:** `expert` → `opencode-go/glm-5.3` (global config, pinned, bypasses pool/budget/failover). `basic` → `opencode-go/deepseek-v4.1-flash` (paid, pinned). Lastresort pool = hy4-flash + muse-ember-1.1 (paid fallback, currently enabled by `paidReserve:5`).
- **Host state:** Cartyssey still had 2 live opencode TUIs (pts/0,1, PIDs 368734/368784, since 11:44Z Dec 25) with Playwright children; the $34.71 expert session itself was last active 13:39Z and ended on weekly-limit (not generating, but TUIs resumable). DroLeZ clean except opencode-web. Cartyssey disk 94% full (20G free), `opencode.db` 7.7G, log 367M.
- **Dirty working tree (important):** local repo already has uncommitted changes that (a) deregister `pool_recheck`/`pool_status` from public tool registry (kept internal), (b) reject hand-named variants instead of coercing, (c) tighten prompts to “retry once… then report” and drop the pool_recheck hint. These are **not deployed** to servers and not committed; incidents ran on deployed/older behavior.

## 7) User-stated constraints for the fix (binding)

1. **Hard cap that cuts mid-session** (the earlier 10¢ gate didn’t) — but see #3/#4.
2. The $34.71 session was an infinite loop and must be understood (addressed above).
3. **`pool_recheck` is removed from the system** (keep it removed).
4. **No dollar limit.** Do **not** add a dollar/cost cap. **Keep the paid-slot (`paidReserve`) cap as-is.** **`expert` agent should not have a (dollar) cap.**
5. **Auto-abort only recurring patterns** (identical failures back-to-back / a repeating pattern). **Do NOT auto-abort failures if they are different.**
6. Must work as a **generic infinite-loop detector for all tasks/sessions (including free models)** — not expert- or paid-specific.
7. Prefer a **deterministic, not time-based** mechanism (time-based exists; want something more deterministic).
8. “Solid solution”.

## 8) Proposed solution (deterministic recurrence detector) — design, not implemented

No dollar logic added. Applies to pooled, pinned (`expert`/`basic`), root, free, paid — every session. Deterministic = signature/count/pattern based; no wall-clock threshold used to decide “loop”.

### A. Action-recurrence watchdog (stops identical/alternating tool loops)
- Feed: `message.part.updated` tool parts (by `callID`, deduped) and `step-finish` parts (already handled in the event hook).
- Per-session signature: `sig = toolName + ":" + stableHash(normalizedArgs)` (stable key order, bounded size). Keep rolling window of last `W` sigs (e.g. 12).
- **Consecutive-identical:** same `sig` back-to-back `K` times ⇒ loop. (K=5 catches the 6,109× bash and 868× bash.)
- **Cycle (alternation/periodic):** tail is a period-`p` sequence repeated `R` times, for `p ∈ {1..3}`, `R >= 3` (p=1 = identical; p=2 catches the DroLeZ A/B grep/tail alternation) ⇒ loop. Pure pattern match on signatures.
- **Step ceiling (count, not time):** `step-finish` count per session; generous hard max (e.g. 200 subagent / 500 per root *user-turn*, reset root on user message) to stop “progressing but never finishes” drift.
- On trip: abort session via existing verified-abort path with explicit reason (`loop: identical tool "bash" repeated 6×` / `loop: period-2 cycle repeated 3× (…)` / `loop: step limit N reached`); record to abort/failure report so parent sees a real cause. No auto-retry, no dollar logic.

### B. Failure-recurrence breaker (stops retry/resume loops) — enforces “only recurring, not different”
- Fingerprint: `fp = (parentSessionID, target, model, causeClass)`, `target = task_id/childSessionID` (or spawn key), `causeClass ∈ {rate-limit, quota, no-slots, provider-error, timeout, aborted, tool-error, empty-response, unknown}` (normalized).
- Rule (deterministic, per target): **allow the first failure and any *different* failure** (different cause OR model OR target resets that target’s streak). On the **2nd identical back-to-back** same `fp` for the same target ⇒ **block** the next resume/spawn for that fingerprint with a hard error naming cause/model/child and required action (`repeated identical failure (rate-limit, model=…, child=…); not retrying unchanged — change model/task or wait for provider condition to clear`). No auto-resume on a tripped fingerprint.
- Optional (your call): per-parent thrash guard — last 5 of 8 outcomes all failures (mixed) ⇒ block with “act on cause” (still no dollar, still recurrence-of-failure). This catches mixed-cause thrash; if you want *only* identical-back-to-back, drop it.
- This directly satisfies: “don’t auto-abort failures if they are different; abort if recurring pattern”.

### C. Prerequisite (required for B to be deterministic, not a “cap”)
- Fix resume/no-claim failover path to **record a real abort cause** and attribute the actual session/model (today it collapses to `unknown`, making “identical” undetectable). Normalize cause into the classes above at record time (classification exists on the owned path).
- Pause receipt / resume path must not drive blind same-child resume once a fingerprint is tripped; code enforces “one retry allowed, 2nd identical = stop”. (Repo prompt already says “retry once”; deployed/server inlined prompt still says “retry costs nothing” and must be aligned.)

### D. Native/config backstop (cheap, deterministic, but not sufficient alone)
- Set `permission.doom_loop: "deny"` and `maxSteps` on injected agents (`explore/implement/context/build/plan` in `src/agents.ts`) and on pinned `expert`/`basic` in each host’s `opencode.jsonc` (pinned are user-owned / merge-without-clobber; plugin must not silently clobber). `doom_loop` catches identical-tool in runtimes that honor it; it does **not** see the failure-resume loop — the plugin detector (B+C) is what solves the $34.71 class.

### E. What is explicitly NOT in this design
- No dollar/cost cap; no per-session spend limit; **no change to `paidReserve`**; **no cap on `expert`** (dollar or otherwise beyond generic step/repetition guards that apply equally to all). No `pool_recheck` re-enabled. No time-based trigger for recurrence (existing hung/stall/overran reaper can remain as a separate stuck-silent backstop, but recurrence abort is count/signature based).

### F. Concrete defaults to ratify
- identical-tool streak `K=5`; cycle `p∈{2,3}`, `R=3`; step ceiling `200` subagent / `500` root per user-turn.
- identical-failure block on **2nd** back-to-back same fingerprint (1 retry allowed). Different failure ⇒ no block.
- thrash guard (optional) 5 failures in last 8 parent outcomes.

## 9) Rollout / implementation notes (risk & ordering)

1. **Cause-recording fix** (resume/no-claim `failOver` + bind/attribute resumed child + normalize cause) — prerequisite for failure-recurrence detector; also fixes the “unknown” reporting bug on its own.
2. **Failure-fingerprint breaker** in cancelled-task/`tool.execute.after`/spawn gate + pause-receipt/resume block on tripped fingerprint. (Must preserve “different failures pass”.)
3. **Action watchdog** in event hook (signature/cycle/step) + verified abort + failure/abort reporting; register pinned+root sessions (pinned currently bypass claim/reaper). Reconcile with uncommitted working-tree changes (pool tools already deregistered; variant rejection; retry-once prompts) — build against working tree.
4. **Config backstop** (`doom_loop` deny + `maxSteps`) in `src/agents.ts` for injected agents AND in `~/.config/opencode/opencode.jsonc` on local + Cartyssey + DroLeZ for `expert`/`basic` + align server prompts/permissions away from “retry costs nothing” / `expert: allow`.
5. **Deploy/propagation gotcha:** oc-sync’s prepared config currently fails to land on servers (rsync-to-dir bug, `bin/oc-sync:1562`) while `sync-hosts` preserves server config → server live config won’t change via normal sync until fixed. So step 4 needs deliberate per-host application (and/or fix the sync-dest) and a decision on which host is source-of-truth.
6. **Tests (per repo convention, node:test, no real pool models):** pure unit for signature/cycle/fingerprint/normalization; integration driving synthetic `message.part.updated`/cancelled-part events; story tagged (next is US-58+).
7. **Unrelated but noted:** Cartyssey TUIs still running (resumable); Cartyssey disk 94% / 7.7G DB / 367M log — housekeeping, not the loop cause.

## 10) Open questions for consultant critique

1. Are the **recurrence thresholds** right (`K=5` identical, `p<=3,R>=3` cycle, step 200/500, 2nd identical failure blocks)? Too low = false positives on legit polling; too high = burn.
2. Should the **mixed-cause thrash guard** (5 failures in last 8, any cause) be included, or strictly “only identical-back-to-back” (and accept mixed-cause thrash)?
3. For a tripped fingerprint, should the block be **session-scoped** (until condition changes / new session) or **time/window-scoped**? (Deterministic preference argues session-scoped + “different cause/model clears”.)
4. Step ceiling is a count (deterministic) but blunt — acceptable as a backstop for all tasks including free models? Per-agent overrides?
5. Resume/no-claim cause-recording fix: also bind resumed child to claim to restore failover/attribution (bigger) vs minimal “record cause” only? (Bigger is more correct; touches risky path.)
6. Confirm scope of step-4 config edits on servers (and whether to fix `oc-sync` rsync-dest now) given the sync drift/overwrite risk.
7. Any objection to keeping the existing time-based hung/stalled reaper as a *separate* stuck-silent backstop alongside the deterministic recurrence detector?

**Bottom line:** the two big burns are (a) a deterministic-identical-action bash loop that defeated progress-based reaping and the (non-)spend cap, and (b) a deterministic-identical-failure resume loop sustained by a cause-recording bug + retry-forever prompt/receipt + pool_recheck re-arming on an exhausted quota. A deterministic recurrence detector (signature/cycle/step for actions; normalized identical-failure fingerprint with “different failures pass” for failures) — plus the cause-recording prerequisite and config alignment — addresses both classes across all models/sessions without adding a dollar cap. This is a design proposal only; nothing was changed.
