# Configuration reference

The plugin options, where the model pool gets its slots, and exactly what LaCode writes into your config. The full option table is in the [README](../README.md#configure); this reference covers the detailed and integration options.

## Pool preset resolution

The slot list is the first of these that yields usable slots:

1. plugin options — `models` in the [tuple](../README.md#configure)
2. `~/.config/lacode/pool.txt` — flat `model [weight] [b:<bucket>] [c:<context>] [notify:on|off]` per line, preferred
3. `~/.config/lacode/pool.json` (its parent directory is created for you)
4. the bundled `presets/free-tier.json`
5. a built-in default, so routing always works

A missing, unreadable or structurally broken source falls through to the next and
logs one warning; nothing here throws into opencode. Sources 2–4 are watched: a
change reloads the slot table, re-binds the variant agents and validates every
unquarantined non-standby primary slot (one real request per model). Weight,
context, bucket and quarantine changes take effect live. **Changing the model
assigned to a slot, or adding/removing slots, needs an opencode restart**:
opencode materialises the variant agents' models at startup, so a runtime
rebind updates the pool table and route log but the already-loaded spawn still
runs the previous model. A change to the plugin's own code also needs one.

**Any model list is accepted, including paid ones** (US-7). There is no free-tier
allowlist anywhere in the package, and no cost check of any kind: only the
structure is validated. The bundled preset is built from free models because
that is a sensible default, not because the pool requires it.

A slot's `weight` (default 1) is its per-pass concurrency budget. Its hard cap is
its `ceiling` (max parallel sessions), which defaults to the weight and can be
raised with a `ceiling` field (flat form `ceil:<n>`; it must be at least the
weight). The pool fills slots in declaration order; when every usable slot has
reached its weight, later passes deepen a slot toward its ceiling. There is no
slot cap, and a model may appear on more than one line — each line is its own
slot with its own weight and ceiling. A `tier` key is the deprecated spelling of
`weight`.

There is **one ordered slot list**, not a separate fallback tier: a later slot is
the implicit fallback for the ones before it and is used only when every earlier
usable slot is at its weight. A legacy `fallbackSlots` array in JSON, or a line
that is exactly `# --- fallback ---` (or `[fallback]`) in `pool.txt`, is still
accepted for compatibility: the marker is ignored and its entries are folded
onto the tail of the same ordered list, with a deprecation warning.

The refresh builds the primary pool as `opencode-go` head (up to 3 slots at
w4/w3/w3), then a provider-diverse middle, then `opencode` tail (up to 2 at w3
with `b:opencode`). A **shared provider** (Mistral, Cloudflare, openrouter, an
unknown provider) is capped at **one slot at w1/w2**, because its free models
spend one account-level quota window and extra slots are not extra capacity.
**Per-model providers** (Google, Groq, `opencode-go`) publish independent model
windows; Google/Groq may use up to two middle slots at w2/w1, while `opencode-go`
is the head. Shared/unknown providers get `b:<provider>` written automatically,
so a limit on one benches all of their slots together; per-model providers get no
bucket token. `opencode-go` and `opencode` are exempt from the diversity trim and
in their tiers may carry w3/w4.

### Paid last resort (cash budget)

`paidReserve` (plugin option) is a **number of cents per paid slot per rolling
hour**. Default **0 = opt-in**; `true` enables at **5¢ per slot** (two paid slots
= 10¢/h); a number sets cents per slot. Each paid spawn is charged from the tokens
the session used times the model's price embedded in its `lastresort` line, so the
budget is real spend, not a count.
The refresh keeps the **two cheapest eligible paid opencode-go models** as
weight-2 `lastresort` lines after the standby block, and rewrites them when the
cheapest models change. The tier is consulted only when **no free primary or
standby is routable** — never for capacity overflow. Paid variants are
auto-allowed; the cash budget is the gate, not a permission dialog. The lines stay
warm even at `0`; a budget change takes effect on the next opencode restart.
While `paidReserve` is enabled, cooling paid last-resort slots join the same
proactive cooldown probe as free slots, so a recovered provider can re-admit
them before the recorded cooldown ends; at `0` the automatic probe skips them, so
a disabled tier spends nothing.

A slot may also declare a shared quota bucket with `b:<name>` on the line (or a
`bucket` field in JSON). A confirmed quota/rate-limit or auth failure on any
member benches the whole bucket, because the sibling would spend the same
exhausted window; timeouts, hangs, empty responses, context overflow and
model-specific errors cool only the affected slot. Without a bucket, the model
is its own bucket. The internal pool status view shows each shared bucket's
effective capacity.

`c:<context>` is the model's context window in tokens; the router skips slots too small for the prompt and otherwise keeps declaration order, and it is optional for hand-written lines.

Each slot gets a `notify` flag that controls the desktop "rate-limit reset"
notice raised when a slot that was cooling for a quota/rate-limit reason becomes
usable again. The default is **provider-based**: on for `opencode` and
`opencode-go` slots, off for every other provider, and that default is
configurable with `notifyProviders` (see below). On a `pool.txt` line, set
`notify:on` to opt a quiet provider's slot into the notice, or `notify:off` to
silence an `opencode`/`opencode-go` slot; `notify:on`/`notify:off` are accepted
explicitly. In `pool.json`, set `"notify": true` or `"notify": false"
(booleans; `on/off/1/0/yes/no` strings are also accepted). If the same model
appears on several lines, it is announced if **any** of its slots has `notify`
on — to fully silence a model, set `notify:off` on all of its lines. An
invalid per-slot `notify` value falls back to the provider default and produces
a warning. The flag gates only the desktop reset notice, not pool routing or
status. Weight/context/bucket/quarantine changes hot-reload; changed slot
models are applied to new messages/spawns via the `chat.message` hook. Slots
added beyond the startup variant set (and paid-reserve variants) still require
an opencode restart, and an in-flight message may finish on its original model.

The plugin option `notifyProviders` sets the provider default:

- Absent → the default stays `["opencode", "opencode-go"]` (unchanged).
- `"all"` → every provider's slots announce the rate-limit-reset notice by default.
- `"none"` → none announce by default.
- `string[]` → exactly those provider ids.

Per-slot `notify:on|off` (or JSON `notify: true/false`) still overrides the
provider default. Invalid `notifyProviders` values produce one warning and fall
back to the built-in default; they never throw.

## Using providers other than opencode

The pool accepts any `provider/model-id` slot. The bundled preset is only an
example, built from opencode/opencode-go models; it is not a requirement. If the
resolved pool came from the bundled preset or the built-in default and none of
the providers it names is configured in opencode, the plugin logs one warning
naming the configured providers and pointing at `~/.config/lacode/pool.txt` or
the `models` option. It deliberately does not auto-select or route to models the
user did not choose.

The internal pool status view reports a provider-neutral structure line when opencode-go is not
available in the running opencode (`pool structure: N slot(s) across M
provider(s); head=..., tail=...`, with no intact/BROKEN verdict). When
opencode-go is available, the existing Go contract verdict (`intact`/`BROKEN`,
opencode-go head / opencode tail) is unchanged.

## Modes

One runtime mode lives on the lacode plugin entry and can be toggled from the TUI:

| Command | Effect |
| --- | --- |
| `/yolo` | Toggle YOLO. Filesystem/file-directory permission requests that would `ask` (`read`, `glob`, `grep`, `list`, `edit`, `write`, `apply_patch`, `external_directory`) and `bash` requests (including git) that would `ask` are approved automatically; `task`, `webfetch`, `websearch`, and `question` still prompt. An explicit `deny` still wins. |
| `/modes` | Show the switch. |

```jsonc
{
  "plugin": [
    ["@lawaty/lacode", { "yolo": true }]
  ]
}
```

The toggle edits the `yolo` option on the lacode plugin entry in your global opencode config (`~/.config/opencode/opencode.jsonc`, or `$XDG_CONFIG_HOME/opencode/opencode.jsonc`), preserving comments. The server reads that file on the next decision — no restart. Turning the mode on also answers requests that are already pending. The lacode plugin entry must already exist in the global config; a project-only entry cannot be toggled.



## Provider manifest

Pool scoring/selection reads provider metadata from the shipped `providers/manifest.json` (via `scripts/provider-manifest.mjs`). User overrides can be added as JSON files in `~/.config/lacode/providers/*.json` (merged over the shipped manifest; malformed overlays are ignored). The stable refresh install copies the manifest alongside `refresh-pool.mjs` in `~/.local/lib/lacode/`.
## TUI sidebar

When the LaCode TUI plugin loads, it replaces OpenCode's built-in sidebar content panels (Context, MCP, LSP, Todo, Modified Files) with LaCode-managed accordion sections for that session. The built-ins are deactivated for the session and the persisted `plugin_enabled` KV is restored immediately, so the next launch or an uninstall still has them enabled. Built-in content panels are replaced/hidden whenever LaCode manages the sidebar, including when no sections are enabled/visible (`sidebar:false` or an empty/disabled section list hides content); the title and footer remain unmanaged.
Config is read at TUI plugin startup (restart opencode to apply changes). Resolution order:

1. inline `sidebar` plugin option in `tui.json` (`false` or object)
2. `sidebar` string path in plugin options
3. `sidebarConfig` path in plugin options
4. `LACODE_SIDEBAR_CONFIG`
5. `~/.config/lacode/sidebar.json` (or `$XDG_CONFIG_HOME/lacode/sidebar.json`)

`sidebar:false` hides all LaCode sidebar content sections. Missing files fall back to defaults; malformed JSON falls back to defaults with a warning.

Schema:

```json
{
  "sections": [
    { "id": "context", "enabled": true, "open": true }
  ]
}
```

- Array order controls display order.
- `enabled` defaults to `true`. `enabled:false` or omitting a section hides it.
- `sections: []` hides all sidebar content sections.
- `open` controls the accordion default open/closed state; click a section header to toggle.
- All displayed sections render as accordions.
- Unknown ids and duplicates are ignored with warnings.

Supported sections (default order):

| id | Label | Default open | Notes |
| --- | --- | --- | --- |
| `context` | Context | yes | Token/context usage. |
| `review-steps` | Review steps | yes | Visible only for primary `review` agent sessions (root, not subagents); mirrors that session's todo list. |
| `todo` | Todo | yes | Hidden on primary review sessions to avoid duplication with Review steps. |
| `files` | Modified files | yes | Session diff summary. |
| `review-files` | Files under review | yes | Changed files from `session.diff`; refreshes every second; capped at 10 rows with overflow. |
| `timeline` | Timeline | yes | Per-session timeline points; `<leader>j`/`<leader>k` move, `<leader>t` toggles specifics. |
| `mcp` | MCP | no | MCP connection status. |
| `lsp` | LSP | no | LSP status. |
| `pool-slots` | Pool slots | no | Reads shared pool state (`~/.local/share/opencode/agent-pool`, overridden by `LACODE_POOL_DIR`) and slot config; shows compact load/ceiling/cooldown/quarantine/tier status. |

Accepted aliases: `modified-files` → `files`, `reviewFiles`/`review_files` → `review-files`, `reviewSteps`/`review_steps` → `review-steps`, `pool`/`poolSlots`/`pool_slots` → `pool-slots`.

Legacy compatibility: `timeline:false` or `timeline:{enabled:false}` hides `timeline`, and `reviewFiles:false` or `reviewFiles:{enabled:false}` hides `review-files`. `pauseKey` and other TUI options are unchanged.

## Plugin options

The full option table is in the [README](../README.md#configure). Listed here
are the detailed and integration options that need more than a table row.

| Option | Default | Meaning |
| --- | --- | --- |
| `promptCritique` | `false` | Opt-in (beta). Prepend a short critique instruction to the prompts of the primary, reviewer, and planner agents (`build`, `plan`, `review`, and any user-defined `basic`/`expert` present). The agent names materially better alternatives with their trade-offs, flags conflicts with conventions or accepted practice, and still does what the user asked. Subagents (`explore`, `implement`, `context`), the hidden `instructions` writer, and pooled variants are untouched. |

```jsonc
{
  "plugin": [
    ["@lawaty/lacode", { "promptCritique": true }]
  ]
}
```

See [Prompt critique](PROMPT-CRITIQUE.md) for the exact behavior and agent scope.

## Vocabulary-aware dictation rewrite

The rewrite is a local CLI flow, not a plugin option. Hex (local, VS Code) runs
a transform that pipes the transcript on stdin into `lacode vocab-rewrite`,
which reads `context.windowTitle` to resolve the workspace, loads its
vocabulary, builds a cleanup prompt plus a `- term` vocabulary block, and calls
`opencode run --pure` with OpenCode's default model. Only the rewritten text is
written to stdout; diagnostics go to stderr. There is no Hex binary on remote
hosts and the transcript never crosses to one.

The workspace map is `~/.config/lacode/workspaces.json`: a normalized window
title maps to a local or SSH workspace and its vocabulary path
(`<root>/.lacode/context/vocab.md`, with a legacy `.opencode/context/vocab.md`
fallback). `lacode workspaces sync` builds it from open VS Code windows plus
unambiguous recent folders; duplicate displays are flagged as ambiguous instead
of guessed, and unknown or ambiguous titles are reported through a notification.
Manual entries are preserved across syncs and can clear an ambiguity.

Local workspaces load terms from `vocab.md`, falling back to project manifests
when it is absent, empty or malformed. SSH workspaces read a local
stale-while-revalidate cache at `~/.local/state/lacode/vocab-cache/`; a stale or
missing cache triggers one background refresh over ssh and the read never
blocks. The default model is tried first with no explicit `--model` flag; on a
rate limit or cooldown the rewrite falls back to non-cooling `opencode-go` pool
slots in declaration order. The run has a 30-second deadline, and any failure
returns the original transcript unchanged.

```bash
lacode workspaces sync [--json]
lacode workspaces list [--json]
lacode workspaces add <title> --root <path> [--host <host>]
lacode workspaces remove <title>
lacode vocab-rewrite [--title <title>] [--model <model>]
```

On the local machine, run `hex commands init` and add a transform to
`~/.config/hex/hex.config.ts` that calls `lacode vocab-rewrite` with
`context.windowTitle` and the transcript on stdin. Disable Hex's built-in
`post_processing` in the same config: the transform runs after Hex's
replacements, so a second correction pass would be uninformed. The full example
is in the [README](../README.md#vocabulary-aware-dictation-rewrite). The full
plugin option table remains in the [README](../README.md#configure).

## Which models run which agent

Only the **pool** writes a model onto a pooled agent, from whichever source wins
above. The pooled bases (`explore`, `implement`, `context`)
and their hidden `<base>-<slot>` variants therefore carry no model of their own: a
model written next to an agent would be a second source of truth that silently
wins whenever routing falls through. Spawn a base and let the pool route it.


## ⚠️ Per-agent tool grants must be in your own config

**LaCode cannot grant tools to its agents, and this is not an oversight you can
work around by configuring it.** If you keep a global `"tools"` block in your
config — for example `"tools": { "playwright_*": false }` — then the pooled
exploration and implementation bases (`explore` and `implement`, plus their
hidden `<base>-<slot>` pool variants, one per resolved slot) lose browser access, and **nothing tells them why**: the tool call is simply
refused mid-task. `context` gets no grant either, which is correct — it
writes the context map's five navigation files plus `vocab.md` and has no
business in a browser.

opencode folds an agent's `tools` into its permission list **at config-load
time**, while decoding the config — before any plugin runs. A plugin's `config`
hook mutates the already-decoded config, so the fold never re-runs and anything
it puts in `agent.tools` is inert. On opencode 1.18.34/1.18.35, a grant
written in your own config shows two `playwright_*` entries — `deny` then
`allow`, last one winning — while the same grant injected by the plugin shows
only the `deny`. LaCode's other injected
fields are not affected; `permission`, `prompt`, `model`, `description`,
`temperature`, `mode` and `hidden` are all read after the plugin hook runs.

**So if you use a global `"tools"` block, declare the grants yourself:**

```jsonc
{
  "tools": { "playwright_*": false },
  "agent": {
    "explore": { "tools": { "playwright_*": true } },
    "implement": { "tools": { "playwright_*": true } }
  }
}
```

The hidden pool variants (`explore-1`, `implement-2`, …) inherit
nothing here — add a line per variant, or drop the global
deny and scope it to the agents that should not have browser access instead.
Note that you cannot *spawn* a variant by name: the pool rewrites
`explore-1` and friends to their base and routes them, so per-variant
permissions only ever apply to a spawn the plugin routed itself.

Separately from permissions, LaCode's injected agent prompts carry a soft
instruction never to use browser automation (`playwright_browser_*`) without
explicit per-request permission, and never as a substitute for file or system
access. It is guidance, not enforcement: a user-defined prompt that replaces a
LaCode agent does not inherit it, so put the rule in your own prompt or the
project's `AGENTS.md` if you override one.

The pool files are the exception to the restart rule: editing `pool.txt`,
`pool.json` or the bundled preset is picked up live — the table reloads, the
variant agents re-bind and every unquarantined non-standby primary slot is
validated. Changing a slot's model still needs an opencode restart, because
opencode materialises the variant agents' models at startup; a runtime rebind
updates the table and route log only. A change to `opencode.jsonc` itself, or to
the plugin's code, also needs a restart.

**The delegation path matters.** The pool routes `task` tool calls whose
`subagent_type` is a bare base name: `explore` or `implement` for a spawner
(`context` is reached through the `/context-*` commands, not by the spawner). A
spawn with no `subagent_type`, an `@explore`/`@implement` mention, or a direct
session prompt naming a base agent does not pass through that hook: it runs
opencode's default/subagent path and inherits the caller's model. Spawn the bare
base through the task tool (`subagent_type: "explore"` or `"implement"`). A
hand-named slot or paid variant is rejected before routing, never coerced. The
plugin logs a warning for the no-`subagent_type` case; the mention/direct-session
case cannot be detected before it runs. Pool status and recheck tools are not
exposed to the spawner; routing and recovery are internal to the plugin. This
refers to spawner/model tools; a read-only operator view is available via the
`lacode pool` / `lacode pool watch [--interval <ms>]` CLI. STATUS `open` means
"not blocked by shared state" (not cooling, not quarantined, under ceiling) —
provider credentials and the catalog are not checked, so `open` is not an
assertion of routability. `LACODE_POOL_DIR` overrides the shared state dir.
`AGENTS` counts a slot's live claims grouped by agent base (`explore`,
`implement`, `context`, …) — the closest data to "sessions per slot". The pool
has no priority-session concept: pick order is declaration order in the slot
list. This read-only CLI is separate from the mutating `/pool` slash command
inside opencode, which edits `~/.config/lacode/pool.txt`.


## What gets injected

**One key per base, plus a variant per slot**: the 5 bases `build`, `plan`,
`explore`, `implement`, `context`, one hidden `<base>-<slot>` pool variant per
resolved slot for each of the 3 pooled bases, and the hidden `instructions`
agent — the one writer of the project's root `AGENTS.md`, reachable only from
the `/agent-instructions` command. Alongside them are two non-pooled primaries:
`review`, a process-only review organizer with no slot, no CLI, no persisted
state (it can fix findings only on explicit request, never edits the context map
or `AGENTS.md`, never stages — you approve by staging, so a staged file is
approved and anything else is not — and leaves fixes unstaged and unapproved).
It keeps the session todo list updated automatically and ends each reply with a
`Next step:` line. `ykb` is a visible `build` variant that asks nothing and is
meant for unattended runs (`question` denied; it decides on its own and keeps
going). It delegates exploration to the pool — direct `read`, `glob`, `grep` and
`list` are denied — and keeps `edit`, `bash`, web and external-directory access.

`build` and `plan` exist in opencode as built-ins, so on a stock config those
two keys are already taken and merge-without-clobber keeps the built-in — the
LaCode definitions of `build` and `plan` are what you get if you remove the
built-ins of those names first.

**Five keys are deliberately not injected.** `basic` is a byte-for-byte
duplicate of `plan` apart from a pinned model, and `plan` is injected instead.
`expert` pins a specific model and carries a personal benchmark note in its
description — a package cannot ship someone else's provider, quota or benchmark
results — though its escalation ladder still resolves, because the two deep
tiers it escalates to *are* injected. And `explore`, `general` and `implement`
are only `{ "disable": true }` stubs: turning off opencode's built-in agents
is a decision about one person's configuration, not a default a package should
impose on a stranger.

One **field** is deliberately not injected: `tools`, for the load-time-folding
reason explained above. Nothing else the plugin writes into an agent is subject
to it.

**Installation merges, it does not clobber** (US-16). An agent, command or
instruction is added only when that key is absent from your config. A
user-defined agent of the same name is left byte-identical — not patched, not
partially merged. Skips are counted and logged once.

**`enabled: false` turns all of it off** (US-17). No pool model rewriting, no
agent injection, no command injection, no reaper timer armed, no
`~/.config/lacode` directory created.

These three are specified in [docs/USER-STORIES.md](USER-STORIES.md) as
US-7, US-16 and US-17, and each has tests.
