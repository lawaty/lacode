# LaCode

> Ultimate opencode setup for Go users

> LaCode ships on the npm **`latest`** dist-tag. Prereleases use
> `beta`: install `@lawaty/lacode@beta`, or pin an exact version.

LaCode is an opencode plugin. It routes delegated work onto a weighted pool of
cheap models instead of the expensive one, reaps subagents that hang without
telling anyone, keeps a maintained map of your repository so agents stop
exploring it cold on every task, and tells you when a parallel session finishes
or is waiting on you — including sessions running on remote hosts over SSH,
where the desktop notification would otherwise die on a machine that has no
desktop.

Install it with one config line. It adds agents and commands it finds missing,
and it never overwrites one you already defined.

Upgrading? See [CHANGELOG.md](CHANGELOG.md) — it ships with the package, so it
is also on disk at `node_modules/@lawaty/lacode/CHANGELOG.md`.

## Why

| Capability | The problem it solves |
| --- | --- |
| Weighted model pool | An expensive main model burns through its quota doing file listing. |
| Per-model cooldowns and failover | A provider rate-limits mid-session and the whole thing hard-fails, while other providers sit idle. |
| Ordered fallback slots | Earlier slots are cooling or full, so later slots in the same ordered list (plus an optional cash-capped paid last resort) absorb the work. |
| Pool refresh resilience | A reboot, a scan timeout or a provider outage used to bench slots and shrink the pool, so a cold start began degraded. |
| Idle-host probe gate | An idle machine kept re-probing cooling models and spending quota for nothing. |
| Deduplicated gateway scans | Gateway aliases mirror the same catalogue, so a refresh paid to scan the same models several times. |
| Watchdog | A wedged or looping subagent holds its slot forever, so the session stalls with no error and no timeout. It kills on silence (5m old + 3m silent), on 10m with no meaningful progress, or at a 30m absolute ceiling — while a tool call in flight suspends the first two. |
| Desktop notifications | With several sessions open you cannot see which one finished, or which is blocked on a question. |
| Permission answers on the popup | An approval blocks a background session, and finding that session just to click Allow is the interruption. |
| YOLO mode | A long task stalls on filesystem permission prompts you would have approved the same way. |
| Unattended `ykb` agent | A long run stalls on questions you would have answered the same way, but YOLO still prompts for task spawns, network access and questions. |
| Timeline threads | A flat summary hides which updates belong to the same piece of work. |
| Browser automation gate | An agent could reach for a browser without being asked. |
| Distinct notification sounds | A popup says something happened, but not at a glance whether it is a finish, a question or a block. |
| SSH notification tunnel | Work on a remote host raises its notification on that host, which has no desktop. |
| Repository context map | Every task starts by exploring your codebase cold, re-deriving the same layout, entry points and boundaries. |
| Standing instructions | The same direction gets repeated every session, or buried in config that is not per-clone. |
| Image attachments anywhere | A TUI with no image support locks vision models out entirely. |
| Prompt critique (beta) | The agent follows a request that conflicts with your rules instead of flagging the conflict first. |

Browser automation, the `expert`/`basic` subagents, and paid reserve models are soft-prohibited and require explicit per-request permission; the free pooled bases (`explore`, `implement`) remain freely usable.

## Getting started

### 1. Install

Add one line to your opencode config — `~/.config/opencode/opencode.json`, or
the `.jsonc` beside it:

```json
{ "plugin": ["@lawaty/lacode"] }
```

**That is the entire install.** opencode resolves an npm plugin specifier itself
and installs it at startup, so there is no `npm install` to run first and no
directory to create. Do not run `npm i -g @lawaty/lacode`: a global npm install is
never consulted by opencode, so it changes nothing about whether the plugin
loads.

To install it for every project on the machine rather than per config, let the
CLI do the same thing:

```bash
opencode plugin @lawaty/lacode -g
```

### 2. Restart opencode

**Plugin code is not hot-reloaded.** The `plugin` array is read at startup, so
without a restart the change does not take effect and the agent set will look
stale for no visible reason. (The pool's slot files are the exception: editing
`pool.txt`, `pool.json` or the bundled preset is picked up live — see
[Configure](#configure).)

### 3. Check it loaded

```bash
opencode agent list | grep -E '^(explore|implement|context)'
```

You should see `explore`, `implement` and `context`, each with one hidden variant
per resolved slot alongside. That is the whole install, and you are done.

Each pool slot controls the rate-limit-reset desktop notice. The default is on
for `opencode` and `opencode-go` slots, configurable with `notifyProviders`
(`["opencode","opencode-go"]` by default, `"all"`, `"none"`, or a provider-id
array); per-slot `notify:on`/`notify:off` (or JSON `notify: true/false`) still
overrides that default.

**If that prints nothing, the plugin did not load** — and opencode will not tell
you: it starts normally, logs nothing, and the agents are simply absent. A
plugin that fails to load is silent by design of the host, so this check is the
only way to know. The
[troubleshooting guide](docs/INSTALL.md#if-the-agents-are-missing) walks the
procedure.

### 4. Use it

Nothing to turn on. Ask for something that delegates, and the pool takes it from
there:

```
> use the explore agent to find where auth tokens are validated
```

Pool routing is automatic and internal (no `pool_status`/`pool_recheck` tools; only bare `explore`/`implement` spawns). To check the surrounding setup:
```bash
/lacode-doctor        # model resolution and OmniRoute — report only, changes nothing
lacode version        # which LaCode is actually running, and whether opencode loads that one
lacode pool [--json]  # one-shot pool snapshot: slots, STATUS (open = not blocked by shared state — not cooling, not quarantined, under ceiling), cooldown, per-slot agent counts; --json emits machine-readable JSON
lacode pool watch [--interval <ms>]  # live refresh; reads the shared state dir each tick (default 1000ms, minimum 100ms; needs a TTY — non-TTY prints one snapshot + hint; q/Esc/Ctrl-C quits)
```

`lacode pool` / `lacode pool watch` are a read-only CLI view (not a spawner tool) and do not expose pool tools to the model.

The `AGENTS` column counts a slot's live claims grouped by agent base (`explore`, `implement`, `context`, …) — this is the closest data to "sessions per slot". The pool has no priority-session concept: pick order is declaration order in the slot list. The view reads the shared state dir (override with `LACODE_POOL_DIR`); provider credentials and the catalog are not checked, so `open` means "not blocked by shared state" only, not "routable". There is one global pool — one ordered slot list — shown by `lacode pool`. The read-only CLI is separate from the mutating `/pool` slash command inside opencode, which edits `~/.config/lacode/pool.txt`.

In a repository with no `.lacode/context/` yet (and no legacy `.opencode/context/`
to migrate), the first session builds it in the background; `/context-init`
forces it, and [Context map](#context-map) explains what it is for.

## Feedback

The feedback path has no telemetry and no analytics — it sends nothing anywhere
— but I would still like to hear from you.

- **Bug or feature request?** [Open an issue](https://github.com/lawaty/lacode/issues).
- **Question, or want to say how you use it?** [Start a discussion](https://github.com/lawaty/lacode/discussions).
- **Found it useful?** A ⭐ on [the repo](https://github.com/lawaty/lacode) helps
  other people find it.

`lacode feedback` prints both links. The one-time hint that points at the issue
tracker is opt-out: set `feedbackHint: false` in the plugin options, or
`LACODE_NO_FEEDBACK_HINT=1` in the environment. It is shown at most once, only
when there is a TUI to show it in; piped, CI and test runs leave the flag
untouched. A toast that fails does not consume the note, so a later interactive
run can still show it.

## Configure

Plugin options are a tuple — the package name, then an options object. Every
option is optional:

```jsonc
{
  "plugin": [
    ["@lawaty/lacode", {
      "enabled": true,
      "models": {
        "slots": [
          { "model": "anthropic/claude-sonnet-4-5", "weight": 2 },
          { "model": "opencode/big-pickle", "weight": 1 }
        ]
      }
    }]
  ]
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | The single off switch. `false` injects nothing at all and does no writes. |
| `models` | — | An inline slot list; `weight` is that line's budget and cap, a model may repeat, and there is no slot cap. Highest-priority source. |
| `modelsFile` | — | An explicit slot file; short-circuits the [resolution chain](docs/CONFIGURATION.md#pool-preset-resolution). |
| `notifyProviders` | `["opencode","opencode-go"]` | Default provider set for the slot re-admission notice. Accepts provider ids, `"all"` or `"none"`; a per-slot `notify:on`/`notify:off` still overrides it. |
| `reapMs` | `30000` | Watchdog interval. Each sweep enforces the silence rule, the 10-minute no-progress stall rule, and the 30-minute absolute ceiling; a tool call in flight suspends the first two. |
| `probeMs` | `900000` | How often benched models are checked by actually using them. Only a cooldown within its final 15 minutes is eligible; daily/quota windows wait for their reset. `0` turns the periodic check off; editing a pool file still re-validates every slot. |
| `idleGateMs` | `900000` | The periodic cooldown probe runs only while a real session was active this recently. `0` removes the gate. An idle host does not re-probe cooling models; the first activity after the window triggers one pass. |
| `selfUpdate` | `true` | Check for a newer release at most once per ~6h and install it in the background; it applies on the next opencode start. `false` — or `LACODE_NO_SELFUPDATE=1` — turns the check off. |
| `feedbackHint` | `true` | Show the one-time feedback note on the first interactive run. `false` — or `LACODE_NO_FEEDBACK_HINT=1` — turns it off. The flag lives in `~/.local/share/opencode/lacode/feedback.json`; nothing is sent anywhere. |
| `promptCritique` | `false` | Opt-in (beta): prepend a critique instruction to primary, reviewer, and planner agent prompts (`build`, `plan`, `review`, and any user-defined `basic`/`expert`). Subagents and pooled variants are untouched. |
| `sound` | `true` | Play a short tone with each notification, one per outcome, so you can tell a finished session from a question or a permission prompt without reading the popup. It is opt-out: `false` — or `LACODE_SOUND=0` (`false`, `off`, `no` work too, and beat the option) — turns the sound off, and anything else, a typo included, leaves it on. |
| `omniroute` | — | Optional [OmniRoute](docs/OMNIROUTE.md) gateway integration. Absent or `{ enabled: false }` changes nothing. |
| `contextAutoUpdate` | `true` | Automatic context-map refresh when a session that edited files goes idle. `false` turns the automatic update off; the `/context-init` and `/context-update` commands still work. |
| `timeline` | enabled | Per-session timeline summary. `false` disables it (`LACODE_TIMELINE=0` does the same); an object sets `intervalMs`, `maxEntries`, `retryMs` and `maxBackoffMs`. Legacy `timeline: false` / `{ enabled: false }` also hides the Timeline sidebar section. |
| `reviewFiles` | enabled | "Files under review" sidebar section listing the session's changed files. `false` — or `{ enabled: false }` — disables it. Legacy flag; also hides the `review-files` sidebar section. |
| `sidebar` | — | TUI sidebar layout. `false` hides all LaCode sidebar content sections. An object (or `sidebarConfig` path) configures section order/visibility; see [Configuration](docs/CONFIGURATION.md#tui-sidebar). |
| `yolo` | `false` | YOLO mode: filesystem/file-directory permission requests (`read`, `glob`, `grep`, `list`, `edit`, `write`, `apply_patch`, `external_directory`) and `bash` requests (including git) that would `ask` are auto-approved. `task`, `webfetch`, `websearch`, and `question` still prompt. An explicit `deny` still wins. The TUI writes this option when you run `/yolo`. |
| `watchMs` | `1000` | How often the pool files are checked for changes. `0` disables live reload. |
| `watchDebounceMs` | `250` | Collapse a burst of editor writes into one reload. |
| Image paste | — | Screenshot paste uses opencode's native Ctrl+V. On remote sessions lacode's TUI PATH shim fetches the desktop clipboard image over the notify tunnel; disable with `LACODE_IMAGE_REMOTE_CLIPBOARD=0` (see [docs/TUNNEL.md](docs/TUNNEL.md)). |

### TUI sidebar

When the LaCode TUI plugin is loaded, it manages the sidebar content sections as LaCode accordions and deactivates OpenCode's built-in sidebar content panels for that session (Context, MCP, LSP, Todo, Modified Files). The plugin restores the persisted `plugin_enabled` state immediately after deactivation, so the next launch or an uninstall still has the built-ins enabled. Built-in content panels are replaced/hidden whenever LaCode manages the sidebar, including when no sections are enabled/visible (the title/footer remain unmanaged).
Sections are configured via `~/.config/lacode/sidebar.json` (XDG config dir), overridable with `LACODE_SIDEBAR_CONFIG`, an inline `sidebar` plugin option in `tui.json`, or a `sidebarConfig` path. `sidebar:false` hides all LaCode sidebar content sections. The config is read at TUI plugin startup — restart opencode to apply changes.

Default section order/labels/open state:

| id | Label | Default open |
| --- | --- | --- |
| `context` | Context | yes |
| `review-steps` | Review steps | yes |
| `todo` | Todo | yes |
| `files` | Modified files | yes |
| `review-files` | Files under review | yes |
| `timeline` | Timeline | yes |
| `mcp` | MCP | no |
| `lsp` | LSP | no |
| `pool-slots` | Pool slots | no |

Schema example:

```json
{"sections":[{"id":"context","enabled":true,"open":true},{"id":"timeline","enabled":true,"open":false}]}
```

Array order controls display order. `enabled` defaults to `true`; `enabled:false` or omitting a section hides it. `open` controls the accordion default open/closed state and can be toggled by clicking the section header. Unknown ids/aliases and duplicates are ignored with warnings; malformed JSON falls back to defaults. Accepted aliases: `modified-files` → `files`, `reviewFiles`/`review_files` → `review-files`, `reviewSteps`/`review_steps` → `review-steps`, `pool`/`poolSlots`/`pool_slots` → `pool-slots`.

The `timeline` section shows per-session timeline summary (`src/tui/timeline.tsx`): short main points (`PRIMARY <point>`, 3-10 words) with optional bullet specifics underneath; newest first; `<leader>j`/`<leader>k` move between points and `<leader>t` expands/collapses specifics. `review-files` lists the session's changed files from `api.state.session.diff(session_id)` (path plus additions/deletions), refreshing every second, capped at 10 rows with a `+N more files` overflow line; it shows whenever the session has changes.

`review-steps` is shown only for primary `review` agent sessions (root session, not subagents) and mirrors that session's todo list; the regular `todo` section is hidden on primary review sessions to avoid duplication. `pool-slots` reads shared pool state (`~/.local/share/opencode/agent-pool`, overridden by `LACODE_POOL_DIR`) and slot config, displaying compact load/ceiling/cooldown/quarantine/tier status (`standby·armed` means the standby trigger is met per the routing predicate; still provider-blind).

Legacy TUI options `timeline:false`/`{enabled:false}` and `reviewFiles:false`/`{enabled:false}` still hide those two sections for compatibility. `pauseKey` and other TUI options are unchanged.

## Modes

One autonomy mode lives on the lacode plugin entry and can be toggled from the TUI:

| Command | Effect |
| --- | --- |
| `/yolo` | Toggle YOLO. Filesystem/file-directory permission requests (`read`, `glob`, `grep`, `list`, `edit`, `write`, `apply_patch`, `external_directory`) and `bash` requests (including git) that would `ask` are approved automatically; `task`, `webfetch`, `websearch`, and `question` still prompt. An explicit `deny` still wins. |
| `/modes` | Show the switch. |

```jsonc
{
  "plugin": [
    ["@lawaty/lacode", { "yolo": true }]
  ]
}
```

The toggle edits the `yolo` option on the lacode plugin entry in your global opencode config (`~/.config/opencode/opencode.jsonc`, or `$XDG_CONFIG_HOME/opencode/opencode.jsonc`), preserving comments. The server reads that file on the next decision — no restart. Turning the mode on also answers requests that are already pending. The lacode plugin entry must already exist in the global config; a project-only entry cannot be toggled.

### Staying up to date

opencode's plugin cache is **write-once**: it resolves `@lawaty/lacode` to an
exact version once and never re-resolves — not on restart, not with
`opencode plugin -g -f`, not with a range pin, not with a tagged config spec.
Nothing in the host re-resolves it, so the plugin owns its own currency
(US-27): at startup LaCode compares its own version to npm's `latest` (at most
once per ~6h, silent when offline) and, when behind, reinstalls its own cache
entry in the background using the opencode binary — no npm or bun required.
The running session keeps its loaded code; the new version takes effect on the
next start, and the log says so. Run `lacode update` to do it on demand, or
`lacode update --check` to just report.

Releases are published to the `latest` dist-tag; prereleases use `beta`. This
check follows `latest`, so a beta install is reported as current even when a
newer beta exists,
and `lacode update` will not move it: pin the version you want in the `plugin`
entry, because a new specifier is what forces a fresh resolve.

### Which LaCode is running

`lacode version` answers it — and the answer is often not the version number you
expected, because the plugin entry in your config decides which copy is loaded:

```bash
lacode version
```

```
version    2.3.0-beta.7
root       /home/you/lacode
source     checkout
commit     <hash> (dirty)
dist       current
config     /home/you/.config/opencode/opencode.jsonc
plugin     file:///home/you/lacode/dist/index.js
this copy  yes — opencode loads this copy
```

`npm ls -g @lawaty/lacode` answers a different question. It reports the package
opencode resolves *by name*, which is not necessarily the one running: a config
may load the plugin by absolute path, and a global install can sit there
reporting a version nothing uses. So this command reads your actual `plugin`
array and says whether it resolves to the copy speaking.

`source` distinguishes a git checkout from an npm install, `commit` and the
dirty flag name what the code was built from, and `dist` is the trap worth
knowing about — opencode loads `dist/index.js` while you edit and pull `src/`,
so a `git pull` can leave you running a build that differs from the installed
package, with nothing failing.
When it reports `stale`, rebuild with `npm run build`. No network is touched;
`lacode update --check` is what asks npm whether something newer exists.

If `lacode pool` says `unknown command "pool"`, your `lacode` on PATH resolves to a
different checkout/install than this repo/build — run `lacode version` (it reports
which copy is answering), use the checkout's own `dist/lacode.js`, or rebuild
(`npm run build`).

## What you get

Two spawner-facing pooled agents: `explore` and `implement` (`context` is the
internal cartographer, run automatically and through `/context-*`). You spawn a
bare base name and LaCode picks the model and slot for it. Behind each base sits
one hidden variant per slot — however many the pool declares. A hand-named
variant such as `explore-1` is rejected, never routed: the spawner is exposed
only to the bare base names and never needs to inspect pool state first.

Alongside them are two non-pooled primary agents. `review` is a process-only
agent for large changes: it groups the unapproved files into features, walks them
one at a time, cites the map's `[binding]` rules, and stages only the current
open feature on explicit user request/approval, one feature at a time
(soft-prohibited), then dequeues the next feature for review — you approve by
staging, so a staged file is approved and anything else is not; there is no CLI,
no log, and no persisted state. `ykb` is a
visible `build` variant that asks nothing and is meant for unattended runs — it
cannot ask questions (`question` denied), delegates exploration to the pool
(direct `read`, `glob`, `grep` and `list` are denied), keeps `edit`, `bash`, web
and external-directory access, and decides on its own and keeps going.

A slot's `weight` is its per-pass concurrency budget, and its default cap. A
larger optional `ceiling` (max parallel sessions; flat form `ceil:<n>`) lets a
later pass deepen the slot past its weight. The pool fills slots in declaration
order; when every usable slot has reached its weight, later passes fill toward
each slot's ceiling, then overflow goes to the least-loaded slot. There is no
slot cap, and a model may appear on more than one line — each line is a separate
slot with its own weight and ceiling — so to give a model more capacity, raise
its ceiling or list it again.

A pool line can carry more than a model and a weight. `c:<context>` is the
model's context window in tokens, so the router can skip slots that are too small
that fits. `b:<name>` puts the slot in a shared quota bucket: a confirmed quota
or auth failure on any member benches the whole group, because a sibling would
spend the same exhausted window; timeouts, hangs and model-specific failures
cool only the affected slot. `tpm:<tokens/min>` is a token-rate budget — effective capacity is the
smaller of `c:` and `tpm:`, and a slot below the 20,000-token/minute minimum is
dropped with a warning. `notify:on` / `notify:off` gates only the "slot
re-admitted" desktop notice, not routing or status. In `pool.txt`, a header line
`# exclude-provider: name[,name]` keeps a provider out of probing, selection and
retention; it survives refresh until you
delete the line. The surrounding detail is in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md#pool-preset-resolution) and
[presets/README.md](presets/README.md).

The pool is **one ordered list**: a later slot is the implicit fallback for the
ones before it and is used only when every earlier usable slot is at its weight.
A legacy `# --- fallback ---` (or `[fallback]`) marker in `pool.txt`, or a
`fallbackSlots` array in JSON, is still accepted: the marker is ignored and its
entries are folded onto the tail of the same ordered list.

The primary pool is **opencode-go head → provider-diverse middle → opencode
tail**. `opencode-go` fills up to 3 head slots at weights 4/3/3 (capacity 7-10)
first. The middle picks the best model from each provider before giving any
provider a second slot: shared-account providers (Mistral, Cloudflare, openrouter,
unknown providers) are capped at **1 slot at w1/w2**, while per-model providers
(Google, Groq) may use **2 slots at w2/w1**. `opencode` fills the final up-to-2
slots at w3 with `b:opencode`. Shared/unknown T2 providers carry
`b:<bucket>` so a quota death benches all of their slots together.
`opencode-go` and `opencode` are exempt from the diversity trim; every other
provider is capped by slot count and 30% weight share. Standbys may use the same
providers as the primaries when extra models are available; the paid reserve
stays on providers disjoint from the primary pool, the score floor relaxes
when rankable providers are scarce, and `# exclude-provider: name until <date>`
directives expire automatically.

Set `paidReserve: true` in the plugin options to enable the paid opencode-go last
resort at **5¢ per paid slot per rolling hour** (two paid slots = 10¢/h); a number
sets cents per slot. Up to every `lastresort` line gets an auto-allowed `<base>-paidN`
variant (no approval dialog — the cash budget is the gate), used only when no free
primary or standby is routable. The generated `lastresort` lines stay warm even at
`0`, and spent budget is charged from actual token usage. It is off by default, so
nothing is spent unless you enable it.

A model that rate-limits or runs out of quota is benched until its window ends,
so one sick provider does not take the pool with it. A daily/quota error on a
shared account window (Cloudflare and openrouter; any provider that reports a
daily quota) cools every slot on that provider; `opencode-go` stays per-model.
Those windows are computed backoff rather than a promise from the provider,
and a quota-shaped one can run for hours — long enough for a provider that has
since recovered, or whose quota you reset in its own console, to stay excluded
while every delegated spawn queues behind the survivors. So LaCode asks instead
of guessing: every fifteen minutes, and the moment a pool file changes (where
it validates every slot, cooling or not),
it probes the benched models whose cooldown is within its final 15 minutes with
one real request on that exact model. A longer window waits for its reset; a
daily quota is not probed at all. Paid last-resort slots join the same cooldown
probe while `paidReserve` is enabled; at `0` they are never probed automatically.
A model that answers is re-admitted
immediately — nothing restarts, nothing reloads — and a model that is still
limited keeps exactly the window it had, because a check must never be the thing
that extends the wait. A model the provider does not serve at all is benched for
the quota cap and named in the report. A model that rejects the agent's model
turn is benched for a week and its recent observed failure is excluded from the
next refresh; the refresh also replaces a transiently failed middle slot with a
healthy candidate when the pool is full.
A change is reported as a toast and a log line; a pass that finds nothing changed says
nothing at all.

The pool works with any opencode provider: put any `provider/model-id` slots in
`pool.txt`/`pool.json`. The bundled preset is only an example; if it or the
built-in default resolves and none of its providers is configured, LaCode logs
one warning (naming the configured providers and pointing at
`~/.config/lacode/pool.txt` or the `models` option) instead of silently routing
to models you did not choose.

Nine commands: `/context-init`, `/context-update`, `/context-review`,
`/lacode-doctor`, `/agent-instructions`, `/pool`, `/reprocess-timeline`,
`/paused` and `/resume`.
Everything is added **only when your config does not already
define it** — an agent or command you wrote yourself is left byte-identical,
never patched or partially merged. `{"enabled": false}` turns the whole thing off
without leaving a trace. The exact injection list, and the five keys that are
deliberately *not* injected, are in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md#what-gets-injected).

One more surface that needs no configuration:

- **Notifications that wait** — on Linux and macOS a notification stays until
  you close it; Windows 10/11 toasts are self-expiring. On Linux a permission
  request carries **Allow once**, **Always allow** and **Deny** buttons, and
  LaCode waits up to ten minutes for the click. See
  [Notifications](docs/NOTIFICATIONS.md).

Two background repairs need no configuration: on Linux, a timer migration
installs or refreshes a systemd user timer that runs `refresh-pool` and
self-heals a missing service unit, stable script, or enablement symlink
(`src/lib/timer-migration.ts`). That timer runs every 12 hours, catches a slot
missed while the machine was off with `Persistent=true`, and deliberately has no
startup trigger; a degraded run rechecks on a 15-minute cadence, and a scan
timeout or network error is not benched — only a scan-confirmed rate limit is.
The refresh worker emits a single compact notification only when the pool
actually changes or a refresh fails (unchanged canary retries stay silent). And
a provider-compat fetch wrapper normalizes object-shaped reasoning in streams
and retries a known flaky upstream 400, so a
provider's response shape or a transient gateway fault cannot fail a spawn
(`src/lib/provider-compat.ts`). Both degrade silently when the platform or host
does not support them.

## Use with other coding agents

LaCode can render its instructions, agent roles, and command templates for other coding agents from the canonical source.

```sh
lacode render --all
```

Run it from the repository root and commit the generated files. Agents without subagents or hooks (Codex, Copilot, Antigravity, generic) maintain the shared `.lacode/context/` map themselves, silently, by following the embedded `context` role carried in the rendered instructions. See [docs/PORTABILITY.md](docs/PORTABILITY.md) for targets, safety checks, and verification status.



## Provider manifest

Pool scoring/selection uses the shipped provider manifest (`providers/manifest.json`, loaded by `scripts/provider-manifest.mjs`). To override provider metadata locally, add JSON files under `~/.config/lacode/providers/*.json` (merged over the shipped manifest; malformed overlays are ignored). Stable refresh installs copy the manifest next to `refresh-pool.mjs`.
## Context map

Agents are stateless between tasks, and exploring your repository is the most
expensive part of any task — so every agent pays for it again, re-deriving the
same layout, entry points and boundaries from scratch. LaCode keeps a short,
maintained map of the repository in `.lacode/context/` (one shared map for all
agents) — five navigation files (`architecture`, `contexts`, `conventions`,
`workflows`, `decisions`) plus `vocab.md`, a cartographer-written dictation
vocabulary outside the map schema: a single `# Vocabulary` heading with at most
40 `- term` lines and no explanations, links, dates or nested bullets — and
injects a standing rule that every agent reads the relevant file before
exploring and starts from the canonical entry points it lists. The map holds
conclusions, not inventories: it answers "what should I look at first?" and
nothing else, which is what makes reading it cheaper than the exploration it
replaces.

It keeps itself current. In OpenCode, when a session that edited code goes idle,
LaCode starts a `context` run that borrows a slot from the same pool every other
subagent uses and updates the map from the changed paths and their architectural
neighbourhood — defaulting to *no edit*, since a changed file is not a changed
fact. In Claude Code the update is delegated to the `lacode-context` subagent
after file-changing tasks; agents without subagents or hooks maintain the map
themselves, silently, following the embedded `context` role. Only the `context`
role ever writes the map; other agents do not report map findings. A legacy
`.opencode/context/` map is moved to `.lacode/context/` once (content preserved;
readers fall back to the legacy path until moved). You can also drive it by
hand, which is the move when you do not trust what you are reading:

```bash
/context-init      # build the map, or verify and refresh an existing one
/context-update    # incremental refresh; accepts a focus, e.g. /context-update src/payments
/context-review    # audit it for staleness, contradictions, duplication and bloat
/lacode-doctor     # check model resolution and the OmniRoute gateway. Report only
/agent-instructions # apply a client instruction to the project's AGENTS.md — client-only, see below
/pool              # rewrite the pool slot table in ~/.config/lacode/pool.txt; picked up automatically
/paused            # list paused sub-agent tasks from the pause ledger (with handoff path, when present)
/resume            # resume a paused sub-agent task by task_id, keeping its context; add new instructions after the task_id to redirect it
```

In the TUI, `alt+p` pauses sub-agent work from any focused session view — including sub-agent views that have no prompt input — and is configurable via the TUI plugin option `pauseKey` (set `"pauseKey": ""` to disable the keybinding). It is registered in a global TUI keymap layer so it works in every view; there is no `/pause` prompt command. From the command palette (default `ctrl+p`) the action is “Pause: abort running sub-agent”. On a viewed sub-agent session it aborts that sub-agent and its active descendants; from the root view it aborts the newest running direct sub-agent and its descendants, falling back to the newest active child session if the parent task part is no longer marked running. The pause writes a ledger receipt (with an inline `Where it stopped` summary and a handoff file under `<pause dir>/handoffs/`) so `/paused` can list it and `/resume <task_id>` can continue the same child with its context intact.

The map is local and untracked — it describes your checkout on your machine, so
it is not committed and not synced. `vocab.md` is local and untracked too, and is
not synced as part of the map schema. If it is missing, agents check, find
nothing and carry on without it. What this buys is tokens not spent
re-discovering structure; as with everything else here, no savings percentage is
published, because none has been independently measured. The mechanism, the
permission rule that makes one writer possible, and what the log lines mean are
in [docs/CONTEXT.md](docs/CONTEXT.md). Automatic map runs also clean up after
themselves: each run's session is deleted once its transcript is written, and
the last 20 transcripts are kept under
`~/.local/share/opencode/lacode/cartographer` (`LACODE_TRANSCRIPT_DIR` overrides
the directory).

### `review`

Select `review` as the primary agent for a large mixed change. It groups the
unapproved files into features, walks them one at a time, may fix findings only
when you ask it to, never edits the context map or `AGENTS.md`, and stages only
on explicit user request/approval, one feature at a time — only the current
open feature's files, never several features at once (soft-prohibited; it does
not run `git add` unless asked) — then dequeues the next feature for review: you
approve by staging, so a staged file is approved and anything else is not. The
agent keeps the session todo list updated automatically
and ends each reply with a `Next step:` line. See [docs/REVIEW.md](docs/REVIEW.md).

## Vocabulary-aware dictation rewrite

If you dictate with Hex, LaCode can correct the transcript using your project's
vocabulary before it reaches the agent. The rewrite runs **locally, in Hex** —
there is no Hex binary on remote hosts and the transcript never crosses to one.
Hex's transform pipes the transcript into `lacode vocab-rewrite`, which reads
`context.windowTitle` to identify the workspace, loads its vocabulary, builds a
cleanup prompt plus a `- term` vocabulary block, and sends it to
`opencode run --pure` using OpenCode's default model. Only the rewritten text
comes back on stdout; diagnostics go to stderr.

**The workspace map** lives at `~/.config/lacode/workspaces.json`. It maps a
normalized window title to a local or SSH workspace and its vocabulary path
(`<root>/.lacode/context/vocab.md`, with a legacy `.opencode/context/vocab.md`
fallback). `lacode workspaces sync` builds it from your open VS Code windows
plus unambiguous recent folders; duplicate displays are recorded as ambiguous
rather than guessed. Unknown or ambiguous titles are not guessed and do not
raise a notification: the rewrite still runs with no project vocabulary, and the
unresolved reason is preserved in the result. Manual entries you add are
preserved across syncs and can clear an ambiguity.

**Vocabulary loading** is local for a local workspace: terms come from
`vocab.md`, falling back to project manifests when that file is absent, empty
or malformed. For an SSH workspace the terms come from a local
stale-while-revalidate cache at `~/.local/state/lacode/vocab-cache/`; a stale or
missing cache triggers one background refresh over ssh, and the read never
blocks on the network.

**Model fallback and fail-soft.** The default model is tried first with no
explicit `--model` flag. On a rate limit or cooldown, or when the default
attempt fails for another reason, the rewrite falls back to non-cooling
`opencode-go` pool slots in declaration order. The whole run has a 30-second
deadline. Any failure returns the original transcript; when the window was
unresolved, the unresolved reason is preserved (including on success or
failure). No partial or guessed output is emitted.

The CLI:

```bash
lacode workspaces sync [--json]                       # rebuild from open windows + unambiguous recent
lacode workspaces list [--json]                       # print the current map
lacode workspaces add <title> --root <path> [--host <host>]  # add/replace a manual entry
lacode workspaces remove <title>                      # remove an entry
lacode vocab-rewrite [--title <title>] [--model <model>]    # rewrite stdin; stdout is the transcript
```

`vocab-rewrite` reads the transcript from stdin, so it is the command Hex calls.
`--title` overrides the window title used for lookup and `--model` pins a model
instead of using OpenCode's default.

### Machine-local Hex setup

Install Hex's command support once, then add a transform to
`~/.config/hex/hex.config.ts`. The transform passes the transcript on stdin to
`lacode vocab-rewrite` and supplies `context.windowTitle` as the lookup key:

```ts
import { defineTransform } from "hex"

export default defineTransform({
  transform: async (context, transcript) => {
    const proc = Bun.spawn(
      ["lacode", "vocab-rewrite", "--title", context.windowTitle ?? ""],
      { stdin: new Blob([transcript]), stdout: "pipe", stderr: "inherit" },
    )
    return await new Response(proc.stdout).text()
  },
})
```

Disable Hex's built-in `post_processing` in the same config — the transform
runs **after** Hex's replacements, so leaving post-processing on would apply a
second, uninformed correction pass over the rewritten text. The cartographer
writes `vocab.md` as part of the context map; the rewrite consumes it, so no
separate vocabulary upkeep is needed.

## Standing instructions

The project's root `AGENTS.md` — created on first use by `/agent-instructions` —
is your own statement of intent: it records
what you want worked on and how you want it approached. It says nothing about
where code lives, so it can never contradict the code, and within that domain
it outranks the generated context files and any agent's inference about what
matters right now.

The file is per-clone and not committed, so it is yours rather than shared
team state. There is no fixed schema and no prescribed headings — you write
whatever you like, and every heading you add is treated as direction.

Anything you have recorded there is read before work starts, and what you have
recorded is treated as settled by the agents — not as permission to skip
reading the code.

**Who may write it.** Every agent is explicitly permission-denied from
touching this path, so no automatic run can ever alter it. The one exception
is the hidden `instructions` agent, reachable solely through the
`/agent-instructions` command.

**`/agent-instructions` — the one sanctioned write path.** Type
`/agent-instructions <text>` and the `instructions` agent applies whatever
instruction you have given to `AGENTS.md`, then reports what it changed. It is
a normal agent turn, not a dead append: tell it what you want and review the
result. The `instructions` agent is the one agent permitted to edit that file,
its write grant is scoped to `AGENTS.md` alone, and no other agent can spawn it —
the command is the only route in. It may also **read** `.lacode/context/` (and the
legacy `.opencode/context/`), so a directive does not restate a fact the map has
already settled or contradict one it has not read; the map stays read-only to
it, and the `context` role remains its only writer.

## Prompt critique (beta)

Off by default, and the default changes nothing. Set `promptCritique: true` on the
LaCode plugin entry and the primary, reviewer, and planner agents — `build`, `plan`, `review`, and any
user-defined `basic` or `expert` — get a short instruction prepended to their
prompts. It makes the agent weigh the request against broad software-engineering
knowledge, name a materially better design, stack, tool, or decision in one or two
sentences with the trade-off, and flag conflicts with project conventions, widely
accepted practice, or deprecated approaches. It is advisory, not a veto: the agent
still does what you asked. Subagents (`explore`, `implement`, `context`), the hidden
`instructions` writer, and pooled variants are untouched, and the prefix is
idempotent.

See [Prompt critique](docs/PROMPT-CRITIQUE.md) for the exact instruction, the full
agent list, and how it differs from `AGENTS.md`.

## Cost

The mechanism is specific and small: bulk exploration, implementation and
repository cartography run on pooled cheap or free subagents instead of the main
model. There are **two separate effects** here, and they are worth telling apart
because only one of them is about money per token:

1. **The tokens are spent on a cheaper model.** A read, a grep, or a mechanical
   edit performed by a near-free subagent costs per-token approximately nothing,
   where the same call on your main model does not. This is the effect people
   usually mean when they say the pool saves money.
2. **The main model's context is never filled with file contents it does not
   need.** A delegated explorer returns a conclusion and a `file:line`, not
   forty tool calls' worth of source. The expensive model spends its attention
   on design work instead of on reconstructing a directory tree, and its context
   window — a hard, non-renewable budget — is spent on reasoning rather than on
   raw file text.

The second is the larger of the two, and it is not a cost-per-token effect at
all: it is a capacity effect. It holds even when the pooled model is not free,
and it is why the pool is scoped to *mechanical* work. Work that needs real
judgement belongs to the main model regardless of what the pool is running,
because pulling a difficult conclusion back through a subagent costs more
context on the far side than reading the file directly would have.

That scoping is why the bundled preset is free: pooled work is work you would
not have wanted the main model to do anyway. **Free is the shipped default, not
an enforced restriction.** The pool is open — it accepts any model you give it,
free, cheap or expensive, and never inspects, prices, warns about, filters or
rewrites one. The only per-model rule is structural: a slot must be written
`provider/model-id` so it is addressable at all. That default lives in exactly one
place, `presets/free-tier.json`, where you can read it and change it (US-7, US-23).

Agents start from the maintained context map above rather than exploring cold, so
the structure of your codebase is written down once instead of re-derived on
every task. Load is counted per model across every agent type and every process,
so a slot cannot hide behind its own dedicated model while another idles, and a
model that just rate-limited one project is skipped by all of them.

**No savings percentage is published here, because none has been independently
measured.** What the mechanism is worth in money depends entirely on the token
mix of your tasks and on the models you compare the pooled run against. A figure
from someone else's workload is not a claim about yours.

The harness exists so you can produce your own number:

```bash
npm run benchmark          # offline simulation from the pinned price snapshot
npm run benchmark -- --real   # runs both sides for real and reads back the tokens
```

Both print tokens and cost for the same scenario run two ways, and both refuse
to emit a number they cannot derive — an unpriced model reports `unknown`, never
`0`. How the two modes differ is in [docs/BENCHMARKS.md](docs/BENCHMARKS.md),
which explains the harness and deliberately contains no results.

`npm run score` is the other measurement: it probes each configured provider's
free models with one tiny request and ranks them by measured latency, context and
output limit. It prints a suggested `pool.txt` but never edits it, and writes the
raw rows to `~/.config/lacode/model-scores.json`. Run it every few days — free
models and quota windows move.

## Remote hosts

Notifications raised on a remote host need a way back to your desktop. The
default hop is a direct `ssh` to your desktop over one warm `ControlMaster`
connection; a reverse forward is the fallback used when `OC_LOCAL_HOST` is unset:

```bash
lacode notify "build finished" "4 files changed"      # local desktop, or forwarded if remote
lacode doctor                                        # what the environment resolves to
```

`lacode notify` is fire-and-forget and always exits 0 — an unreachable desktop
must never be able to fail the process that tried to notify you. The one
exception is an actionable notification — one carrying a permission request id
— which waits for the click, because the answer is the whole point of it.
That click path is Linux-only: the popup carries **Allow once**, **Always allow**
and **Deny**; macOS and Windows get plain/non-actionable notices.
`lacode forward HOST -- COMMAND` runs a command on another host over ssh and
exits with its status.

The full CLI is `notify`, `forward`, `workspaces`, `vocab-rewrite`, `doctor`,
`pool`, `feedback`, `version`, `update`, `receive` and `tunnel setup`. `workspaces` and
`vocab-rewrite` are the vocabulary flow described above. `version` reports which copy of LaCode is running —
and whether opencode is loading that same copy — and `update [--check]` refreshes
an installed one. `feedback` prints the Issues and Discussions links; it opens
nothing and sends nothing. `receive` is the desktop end of the tunnel (the forced
command a remote key is restricted to) and `tunnel setup` provisions the key and
the forward.

Configuration, the payload format, the receiver contract and holding the forward
open are in [docs/TUNNEL.md](docs/TUNNEL.md).
Platform adapter matrix, env vars and Windows caveats: [Notifications](docs/NOTIFICATIONS.md).

### `lacode-voice`

`lacode-voice` manages the local voice sidecar: `start`, `doctor`, `status`, and
`model fetch-model`. The model download shows a byte progress bar on a TTY.

In the TUI, the palette commands `Voice: dictate`, `Voice: answer question or
permission` and `Voice: check setup` (registered as `lacode.voice.dictate`,
`lacode.voice.answer` and `lacode.voice.check`) drive that local sidecar through
the keymap; the dictate and answer keys bind to the first two when enabled.

## Further reading

Optional. Nothing above needs any of it — this is where the detail lives once you
want it.

| | |
| --- | --- |
| [Install and troubleshooting](docs/INSTALL.md) | Where opencode puts the package, what to do when the agents are missing, the version matrix, macOS differences, and the `lacode` CLI. |
| [Configuration reference](docs/CONFIGURATION.md) | Every plugin option, how the pool resolves its slots, per-agent tool grants, and exactly what gets written into your config. |
| [Prompt critique](docs/PROMPT-CRITIQUE.md) | The opt-in critique instruction: what it says, which agents receive it, why it is narrower than `AGENTS.md`, and how to turn it on. |
| [OmniRoute gateway](docs/OMNIROUTE.md) | The optional local gateway integration: setup, full option set, a latency-measured free combo, and its troubleshooting table. |
| [Context map](docs/CONTEXT.md) | The mechanism behind `.lacode/context/` (and the legacy-path migration) — the one-writer rule, the files, and what the log lines mean. |
| [Remote hosts and notifications](docs/TUNNEL.md) | The SSH notification hop, payload format, receiver contract, and holding the forward open. |
| [Benchmarks](docs/BENCHMARKS.md) | How the cost harness works, and why it deliberately publishes no savings number. |
| [User stories](docs/USER-STORIES.md) | The behavioural contracts behind all of the above, written so a test can assert them. |
| [Operations runbook](OPERATIONS.md) | Maintainer-facing: what runs where, what needs a restart, how the pieces are distributed across machines. |
| [Changelog](CHANGELOG.md) | What changed in each release. |

## Development

```bash
npm run build          # esbuild -> dist/ (what the tarball ships)
npm test               # node --test tests/ — offline, no network, no running server
npm run benchmark      # the cost harness; see docs/BENCHMARKS.md
npm run score          # rank free models by context, output and measured latency
npm run refresh-pool   # refresh the local free-tier pool; --print/--dry-run keep generated pool text on stdout
```

Node ≥ 22.18.

Shared terminal presentation lives in `scripts/cli-display.mjs`. It is
zero-dependency and ES2019/Node-12-safe; color and progress are enabled only on
a TTY, progress writes to stderr, and `NO_COLOR`/`FORCE_COLOR` are honored.
The Node CLI scripts keep result output on stdout and write progress/headings to stderr; `--print`/`--json` output is unchanged.

`npm run build` compiles each entry point in `package.json` (`exports` and
`bin`) into `dist/` with esbuild, one bundle per entry point, so nothing in
`src/` has to be renamed to satisfy node's ESM resolver. `@opencode-ai/plugin`
and the node builtins are external — see the header of `scripts/build.mjs` for
why a peer dependency must never be inlined. `dist/` is generated and
gitignored; `prepack` builds it, so `npm pack` cannot produce a stale tarball.

The sources are TypeScript and the tests import `src/` directly (node strips the
types outside `node_modules`, which is exactly where the tests live), so the
loop is: edit `src/`, run `npm test`. Only the packaging fixtures build, and
they call the same `scripts/build.mjs` the tarball does.

`tests/stories/` holds the story suites and `tests/stories/coverage.test.mjs`
is the guard: it reads the `### US-N:` headings out of `docs/USER-STORIES.md`
and the `[US-N]` markers out of the test names and fails if they disagree, in
either direction. **A test that covers a story must have the id at the start of
its name** — `test("[US-7] a paid model is accepted")` — or the coverage guard
fails it.
A story with no test is as much a failure as a test naming a story that does not
exist.

## License

MIT licensed. Based on work by [lawaty](https://github.com/lawaty/lacode).
