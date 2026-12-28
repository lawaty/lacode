# Architecture — LaCode (`@lawaty/lacode`)

This repo is an **npm-distributed opencode plugin**, published as
`@lawaty/lacode` from `github.com/lawaty/lacode`.

**Two trees, not one.** The package is this repo; the author's live opencode
config is a *separate* tree at `~/.config/opencode` (`opencode.jsonc`, `AGENTS.md`,
`commands/`, `rules/`, `.lacode/prompts/`, `.env`) — not in git, not published,
not in this repo. Every path below that names a config file means that second
tree; `OPERATIONS.md` §Components is the authoritative split and `bin/oc-sync`
crosses it. Sharp edge: `git remote -v` still reads
`git@github.com:lawaty/opencode-setup.git` — only the remote is unrenamed.

Authoritative docs: **`README.md`** (product), **`OPERATIONS.md`** (runbook), **`docs/`**
(`USER-STORIES.md` = 51 contracts `US-1`..`US-54`, plus `CONFIGURATION.md`,
`OMNIROUTE.md`, `INSTALL.md`, `CONTEXT.md`, `BENCHMARKS.md`, `TUNNEL.md`),
**`presets/README.md`**. This map links, never restates.

## Layers

1. **Package entry** — `src/index.ts` is the **only** module in `src/` that
    exports a `Plugin`, and is `package.json`'s `.` export. It calls the ten hook
    factories (agent-pool, context-autoupdate, notify, self-update, feedback,
    omniroute, provider-compat, image-paste, timeline, modes), merges what they
    return into one `Hooks` object, and orders `config` injection: agents →
    prompt-critique → commands → **omniroute** → **pool**. Feedback and self-update return no hooks
    at all — they fire their one-time notes at load (contexts.md §19).
   Image-paste contributes the one `command.execute.before` hook (contexts.md §17); its own
   `experimental.chat.system.transform` runs `scrubSlotNames()`
   (`src/lib/prompt-guard.ts`) over every system string, so no pool slot name
   reaches a model even from a stale prompt file (decisions.md). OmniRoute
   precedes the pool so a pool slot naming an
   `omniroute/<id>` model resolves instead of the pool warning the provider is
   not configured — it registers a provider and writes the pool **nothing**
   (US-28, contexts.md §12); the pool binds last because it writes models into
   the objects agent injection just created. Every factory is
   isolated by `settled()`, so one rejection costs a feature, never the process.
2. **Declarative config — the author's `~/.config/opencode/opencode.jsonc`**
   (boundary: contexts.md §3). It owns 8 agent keys (3 `disable: true` stubs plus
   `build`, `plan`, `basic`, `expert`, `context`), the plugin entry, permission
   blocks, the Playwright MCP entry and `instructions`, and declares **no provider
   whitelists**. This repo's share of that layer is `.lacode/prompts/*.txt`
   (read by `build`/`plan` via `{file:./…}`); injected prompts are inline.
3. **Injected definitions** — `src/agents.ts` / `src/commands.ts` push agent and
   command definitions into a user's config **only where the key is absent**,
   replacing the hand-maintained `opencode.jsonc` copies for a package consumer.
4. **Shared library** (exports no plugin) — `src/lib/pool.ts` (state, slot
   decision, cooldowns, claim/limit files, `resolveModels()`),
   `src/lib/probe.ts` (settles a cooldown by **using** the model; the one
   `lib/` module that talks to opencode, through a hand-written `ProbeClient`
   structural type — contexts.md §14),
   `src/lib/omniroute.ts` (OmniRoute config parsing, model filtering/selection,
   the gateway's HTTP surface — imports nothing from opencode or `src/plugins/`),
   `src/lib/selfupdate.ts` (registry compare, update lock),
   `src/lib/package-root.ts` (package root discovery), `src/lib/writer-rule.ts`,
   `src/lib/notify.ts` + `src/lib/notify-adapter/` (desktop-notification
   primitives the tunnel and the tests share),
   `src/lib/agent-instructions.ts` (shared agent/command names),
   `src/lib/clipboard.ts` (clipboard image reading),
   `src/lib/reporter.ts` (failure reporting sink, never throws, side-effect free, secrets redacted),
   `src/lib/desktop-notify.ts` (session-less desktop notices),
   `src/lib/prompt-guard.ts` (`scrubSlotNames()`),
   `src/lib/map-schema.ts` (map contract/lifecycle),
   `src/lib/cartographer-prompt.ts` (cartographer prompt),
   `src/lib/feedback.ts` (feedback hint).
5. **Hook factories** — `src/plugins/agent-pool.ts`, `context-autoupdate.ts`,
    `notify.ts`, `omniroute.ts`, `selfupdate.ts` (the last returns no hooks at all
    — it only fires the version check at load), `feedback.ts` (likewise: one
    toast at load, contexts.md §19), `image-paste.ts` (reads a
    clipboard image via `src/lib/clipboard.ts`, or image files from `/image`
    arguments, and inserts them as `FilePart`s on the `image-in-cb` / `image`
    commands through `command.execute.before`), and `timeline.ts` (per-session
    timeline summarizer: summarizes root sessions on a timer into
    `~/.local/share/opencode/lacode/timeline/<sessionID>.jsonl`, running in its
    own internal session titled `timeline (auto)`; contexts.md §20). Plain async
    functions returning `Promise<Hooks>`, deliberately **not** `Plugin`s.
6. **Portable transport** — `src/tunnel/index.ts` (`@lawaty/lacode/tunnel`) and
   the `bin/lacode` CLI it backs: no knowledge of any one person's SSH topology,
   systemd units or marker files. Cross-process state lives in
    `~/.local/share/opencode/agent-pool/` (`claims.<pid>.json`,
    `limit.<provider>__<model>.json`) — claims and limits are write-only-own,
so no locking is needed. There is no shared cursor: routing is an ordered fill
over live claims (repeated to each slot's ceiling), so no process holds a position file
    (decisions.md).
7. **Local-only personal scripts** — `bin/oc`, `bin/oc-notify`,
   `bin/oc-notify-receiver`, `bin/oc-tunnel-preflight`, `bin/oc-sync`, plus the
   two retention sweeps — `scripts/retire-old-sessions.mjs` (whole sessions) and
   `scripts/prune-old-events.mjs` (the event log) — their `systemd/` units, and
    the release host sync `scripts/sync-hosts.mjs`; not published, not synced,
    and nothing shipped depends on them (contexts.md §9, §15, §16, §18). Their
    shared `scripts/cli-display.mjs` helper is shipped for the toolchain below:
    `scripts/score-models.mjs` (`npm run score`) is shipped with `scripts/pool-selection.mjs` (pure policy the scorer imports:
    `selectPool()` owns floors and tiers; refresh-pool only renders its
    `selection`), `scripts/refresh-pool.mjs`, and `scripts/cli-display.mjs`.
    Refresh imports `scripts/provider-status.mjs`, the live status signal; `--install-timer --stable` copies the refresh toolchain to `~/.local/lib/lacode/` (refresh-pool, score-models, pool-selection, provider-status, cli-display, probe-result) plus its `jsonc-parser` dependency.
    The scorer also imports `scripts/probe-result.mjs` (pure guards
    `hasDirectAnswer()`/`hasSessionAnswer()` that reject empty completions from
    reasoning models); it is shipped and copied with the stable timer install. For `opencode`/`opencode-go`
    it probes via a temporary local `opencode serve --pure` session — also for providers with no direct endpoint or an unexpanded `${...}` URL, and when a direct probe fails on credential/routing — others directly; only `opencode`/`opencode-go` stay cost-0 (`--free-only` restores
    cost-0 everywhere — provider credits cover priced models elsewhere). It
    filters to concrete text-in/text-out chat models (skips media/safety/meta-router)
    and writes `selection`/`warnings`/`retry` + raw results to
    `~/.config/lacode/model-scores.json`.
8. **Tests** — `tests/` (contexts.md §8). The tree carries **no
   `.github/workflows/`**; the shipped file list is guarded by `package.json`
   `files` plus `scripts/build.mjs`'s manifest assertion.
9. **Protocol / governance** — `AGENTS.md`, `commands/context-*.md`,
   `.lacode/prompts/context.txt`, `docs/CONTEXT.md`, and the derived map
   `.lacode/context/` (the five navigation files; gitignored, never synced). The first three live in the
   author's config tree.

## Entry points

Start here, then follow the subsystem in contexts.md — its start-here lists own
the `src/lib/*` export details.

- `src/index.ts` → `LaCode`; `enabled: false` returns inert hooks and
  short-circuits before any factory runs. Factories run in order: agent-pool,
  context-autoupdate, notify, self-update, feedback, omniroute,
  provider-compat, image-paste, timeline; `provider-compat` installs a global
  fetch normalizer at load (before first provider call).
- `src/plugins/agent-pool.ts` → `agentPoolHooks()` — task routing, limit
  detection, route preflight (`pickWorkingSlot()`), the 30s hang reaper, cooldown
  probing (`pool_recheck` plus the 15m pass), `pool_status`, the `config` hook
  that binds pooled variants to slot models, and hot-reload of the slot table
  when a pool file changes (`watchMs`/`watchDebounceMs`). It also writes the pause receipt and ledger record for cancelled tasks (`src/lib/pause.ts`, contexts.md §5).
- `src/plugins/context-autoupdate.ts` → `contextAutoUpdateHooks()` — idle
  trigger that spawns `context`; runs the writer-rule check, applies map
  lifecycle/audit, and retires the cartographer's session (transcript kept) when
  a run ends.
- `src/plugins/notify.ts` → `notifyHooks(input, options, deps)` — the six
  session/question events; third parameter is the `NotifyDeps` seam (`deliver`
  for a notification, `close` for a dismissal). Per-session stores `active` /
  `titles` / `live` are FIFO-capped at 500 (`MAX_TRACKED_SESSIONS`) via
  `rememberActive()` / `rememberTitle()` / `rememberLive()` — always write
  through those helpers, never `active.add` / `titles.set` / `live.set`
  directly. The plugin never closes a popup itself: it asks the **helper**,
  because only the desktop knows the notification id (contexts.md §10,
  workflows.md §7).
  It writes to opencode in exactly one place: a permission reply, and only one
  the user chose by clicking a button on the notification
  (`postSessionIdPermissionsPermissionId`; workflows.md §7, decisions.md).
- `src/plugins/omniroute.ts` → `omniRouteHooks(input, options, deps)` — optional
  one-`config`-hook factory registering a local OpenAI-compatible gateway as
  `provider.omniroute` and nothing else: it writes no pool file and no variant
  (US-28; contexts.md §12, workflows.md §9). `deps` injects `fetchImpl` / `env`
  / `now`.
- `src/plugins/provider-compat.ts` → `providerCompatHooks()` — load-time fetch
  wrapper that normalizes `choices[].delta.reasoning` / `choices[].message.reasoning`
  between object and string shapes for OpenAI-compatible streams (via
  `src/lib/provider-compat.ts` `reasoningText()`), retries a flaky upstream
  400 (`reasoning_display`) up to `UPSTREAM_ATTEMPTS` times on the request side,
  and replays a 400 matching the schema-rejection pattern once with text-only
  `messages[].content` arrays flattened to strings (non-text parts disable the
  retry); installed by `src/index.ts` before the first provider call; returns
  empty hooks plus `dispose()` to undo; idempotent; never blocks requests.
- `src/plugins/image-paste.ts` → `imagePasteHooks(input, options?, deps?)` —
  the `command.execute.before` hook behind `/image-in-cb` (clipboard image via
  `src/lib/clipboard.ts`) and `/image` (file paths: quoted / `~` / glob
  arguments, per-message caps). It inserts each image as a `FilePart` before the
  command's first text part. `enabled: false` returns `{}`; `maxBytes` / `dir`
  (or `LACODE_IMAGE_MAX_BYTES` / `LACODE_IMAGE_DIR`) tune the 4 MiB per-image limit
  and the image store, `maxImages` (or `LACODE_IMAGE_MAX_IMAGES`, default 10) the
  per-message count; `deps.readClipboard` is the test seam. Every failure logs and
  toasts without breaking the message (contexts.md §17, workflows.md §12).
- `src/plugins/timeline.ts` → `timelineHooks(input, options)` — per-session
  timeline summarizer; `timeline: false` (or `LACODE_TIMELINE=0`) disables it.
  Summarizes root sessions on a timer into
  `~/.local/share/opencode/lacode/timeline/<sessionID>.jsonl` via its own
  internal session titled `timeline (auto)` (contexts.md §20, workflows.md §14).
- `src/plugins/modes.ts` → `modesHooks(input, options)` — autonomy mode: YOLO
  auto-approves filesystem/file-directory and `bash` `ask` permissions (`read`,
  `glob`, `grep`, `list`, `edit`, `write`, `apply_patch`, `external_directory`,
  `bash`) at runtime and relaxes those YOLO rules at startup
  (`applyYoloPermissions()`); `task`, `webfetch`, `websearch`, `question` still
  prompt and `deny` wins. Reads/writes the lacode entry in the global opencode
  config (contexts.md §22).
- `src/tui/index.ts` → the published TUI plugin (`./tui` export,
  `TuiPluginModule`): voice dictation/answers via Groq Whisper, loaded through
  `tui.json`, not the main plugin entry; `src/tui/*` is a separate tree from
  `src/plugins/*`. It mounts `src/tui/timeline.tsx` and `src/tui/review-files.tsx`
  by default (`timeline` / `reviewFiles`: false disables) so both sidebars ship in
  `dist/tui.js` (contexts.md §20, §23), and configures `src/lib/reporter.ts` sinks.
  It also registers the pause command (`src/tui/pause.ts` `runPauseSubagent()`,
  default `alt+p`, TUI `pauseKey` configurable/disableable, `/pause` fallback),
  which aborts the viewed sub-agent session or the newest running direct task from
  root (never the parent) so the server plugin writes the receipt (contexts.md §5, §21).
- `bin/lacode-voice` → the voice daemon CLI (`start`/`doctor`/`status`):
  owns audio capture, wake-word detection, VAD and transcription, and serves
  transcripts over a local TCP socket (`src/voice/*`). Published as
    `dist/lacode-voice.js`; optional `@picovoice/porcupine-node` and `vosk`
    dependencies.
- `src/agents.ts` / `src/commands.ts` — `buildAgentSet()`, `applyAgents()`,
  `applyCommands()`.
- `src/lib/prompt-critique.ts` — `applyPromptCritique()` — opt-in (`promptCritique: true`)
  prefix of the critique instruction to `build`/`plan`/`review`/`basic`/`expert` prompts only;
  idempotent via `PROMPT_CRITIQUE_MARKER` (contexts.md §1).
- `src/plugins/feedback.ts` → `feedbackHooks()` — the one-time feedback toast at
  load; `feedbackHint: false` (or `LACODE_NO_FEEDBACK_HINT=1`) opts out, and it
  is silent off a TTY, in CI, or when its flag cannot be written. `lacode
  feedback` prints the same two links (contexts.md §19).
- `src/lib/map-schema.ts` / `src/lib/cartographer-prompt.ts` — the enforced map
  contract and the prompt the cartographer runs (contexts.md §6, §7).
- `src/tunnel/index.ts` + `bin/lacode` (`notify|forward|workspaces|vocab-rewrite|rewrite-log|doctor|feedback|version|update|receive|render`
  and `tunnel setup`) — the published transport and its CLI (workflows.md §6); the `review` agent is process-only, with no CLI (contexts.md §23). `src/lib/rewrite-log.ts` persists per-workspace rewrite outcomes as JSONL under `~/.local/state/lacode/rewrite-logs/` (one file per workspace key, plus `_unresolved.jsonl`); `lacode rewrite-log path|list|tail` reads them. `lacode render` (dynamic-imported from `src/lib/render/cli.ts`, contexts.md §24) is the portable-render CLI, not part of the transport. — See `src/lib/rewrite-log.ts`, `bin/lacode` (verified 2026-12-15)
- `bin/oc-notify-receiver` — the **local** end of the author's tunnel and a
  documented contract for users (`docs/TUNNEL.md`), because it is not in the
  tarball. `bin/oc-sync` flags: contexts.md §9.
- `presets/free-tier.json` — the bundled slot table; contexts.md §2 has the
  resolution chain reaching it.

## Dependency rules

- **`src/index.ts` is the only `Plugin` export.** A module that exports a
  `Plugin` from anywhere else breaks the "one plugin, one module" contract the
  story suites assume (contexts.md §8).
- Root `plugins/*.ts` are **tracked** thin re-export shims that keep the
  *working tree* auto-loading while development happens in `src/`. Exactly one
  plugin export each, not published. There is **one** shim, `plugins/lacode.ts`,
  and it re-exports the whole plugin (`src/index.ts`): per-feature shims never
  created the agents and never injected the commands, so a host that loaded only
  them bound zero pool variants and had no `/context-*` commands. Those hosts run
  raw `src/`; the tarball runs `dist/`.
- `src/plugins/*` → `src/lib/*` only, never the reverse (conventions.md
  §Layout), with one narrow exception: `src/plugins/notify.ts` imports `isRemote()` from `src/tunnel/index.ts` for its one-shot health check (workflows.md §7), so the remote verdict is the tunnel's, not a second copy. Two deliberate edges inside `src/lib/`: `notify.ts` → `pool.ts` `isLimitText()` and `probe.ts` → the same matcher, so "rate limit" means one
  thing everywhere (a pool edit to the matcher also changes which session
  errors reach the desktop and how a probe failure is reported). Never fork a
  second boolean matcher; where a caller needs the *name* rather than the
  verdict, read it from `pool.limitReason()` (contexts.md §14).
- `src/tunnel/index.ts` → `src/lib/notify-adapter/*` (exec, ids, probe, sound,
   text, types, and `adapters/freedesktop.ts`) for the desktop-notification
   primitives, which it re-exports so the published `dist/tunnel.js` surface is
   unchanged; and → `src/lib/notify.ts` for the
   notification state directory and the safe-key rule: the plugin needs them too, and the plugin
  may import `src/lib/*` only — so the shared half lives in `lib/`. The tunnel
  **re-exports** `notificationStateDir()` / `notificationIdFile()` /
  `safeCorrelationKey()`, because `dist/tunnel.js` is a published entry point
  and its surface may not change. `src/lib/notify.ts` holds the notification
  policy **and** that directory's filesystem IO (the claim files, the id
  files, and the per-session completion marker), so it is not a pure module and
  must not import from `src/plugins/`.
- `src/commands.ts` → `src/lib/pool.ts` for **template text only**: the `/pool`
  command interpolates `USER_MODELS_TXT`, `MAX_WEIGHT` so the rules
  it states to the client are the ones the loader enforces (contexts.md §1).
- **One writer per file, enforced by permission** — `context` alone writes the five
  generated files in `.lacode/context/`; the project's root `AGENTS.md` is the
  standing-instructions file and only the hidden `instructions` agent may write it,
  reachable solely through the user's `/agent-instructions` command (contexts.md
  §7, conventions.md).
- Notifications go through one implementation — the `lacode` CLI
  (`bin/lacode notify` / `src/tunnel/`), with the author's bash `oc-notify` as a
  last-resort fallback — never a second (workflows.md §7 has the resolution order).
- **The tunnel hop is DATA, never a command** (workflows.md §6) — the single
  most consequential rule in this repo.
- Nothing hot-reloads: changes to `opencode.jsonc`, `presets/`, `src/`, or
  `plugins/` require restarting every running opencode process.

## Publishing boundary

The package ships a **compiled `dist/`, not the raw `src/`**: `npm run build`
(`scripts/build.mjs`, esbuild, run by `prepack`) bundles one file per entry
point. Node refuses to strip types under `node_modules`, so a tarball holding
TypeScript breaks `lacode --help` and any plain-node import while still working
inside Bun-run opencode; the peer SDK and node builtins stay external, because a
second module instance would break plugin identity.

`files` = `["dist", "presets", "sounds", "LICENSE", "CHANGELOG.md", "README.md", "docs", "scripts/probe-result.mjs", "scripts/score-models.mjs", "scripts/pool-selection.mjs", "scripts/cli-display.mjs", "scripts/provider-status.mjs", "scripts/refresh-pool.mjs"]` — that list **is** the shipped product. `main`/`exports`/`bin` point at `dist/*.js`
(`.`, `./server`, `./pool`, `./agents`, `./commands`, `./tui`, `./tunnel`,
`./package.json`, `bin: dist/lacode.js`, `dist/lacode-voice.js`), and `assertManifestIsBuilt()` fails the
build when a manifest target is missing or still TypeScript. There is **no
`./omniroute` export** — the library reaches users only inside `dist/index.js`.
Not shipped: `tests/`, `OPERATIONS.md`, `.env*`, `.github/`, `opencode.jsonc`,
root `plugins/`, every `bin/oc*` script. Consequences:

- `bin/oc-notify-receiver` is **not** in the tarball, so `docs/TUNNEL.md`
  documents the receiver as a contract the *user* satisfies on their desktop.
- Standing instructions are **not** injected into `instructions`. opencode loads a
  project's root `AGENTS.md` into every session natively, so that file is the one
  place they live, written only through `/agent-instructions` (contexts.md §7).

A stable release publishes on the **`latest` dist-tag** (`package.json`
`publishConfig.tag`); prereleases use `beta`. npm's publish notice reports the
CLI's default rather than the resolved tag, so the registry is the authority:
`npm view @lawaty/lacode dist-tags` says where a release landed. A publish also
deploys itself: `postpublish` runs `scripts/sync-hosts.mjs` and then `./bin/oc-sync`, so the published tarball is installed on every host and the config tree is synced (contexts.md §18, workflows.md §13).

The self-update check and `lacode update` ask the registry for `latest` only
(`REGISTRY_LATEST`), so they follow stable releases: a beta install reads as
current even when a newer beta exists and `lacode update` will not move it. Pin
an exact version in the plugin entry: a new specifier is what forces opencode to
re-resolve the package.

## Agent families

- [binding] Pooled bases (`explore`, `implement`, `context`) use context-aware ordered fill over one ordered slot list (`pickSlot()`); later slots are implicit fallbacks, and hand-named `<base>-N` is coerced to base. — See `src/lib/pool.ts` `pickSlot()`, `contexts.md` §4 (verified 2026-12-05)
- **Unpooled** — `basic` and `expert` each pin a dedicated model and live **only
  in the author's config**; the plugin deliberately does not inject them and a
  package consumer never gets them. There is no deep tier: `explore-deep` /
  `implement-deep` were removed rather than left to fall back to a main model, so
  escalation stays inside the pooled bases.
- **The `instructions` agent** — hidden, `mode: "subagent"`, injected by
   `buildAgentSet()` and spawnable by **nothing**: it is in no agent's `task`
allow-list, so the user's `/agent-instructions` command is the only route in.
  Its **write** grant reaches the project's root `AGENTS.md` alone; its **read**
   grant reaches that file plus `.lacode/context/**` (both path spellings; map dir from `src/lib/context-dir.ts`), so
  an `/agent-instructions` directive can check the map first and stays read-only
  to it. It holds the one grant the writer guard exempts (by name). It is not a
  pooled base and owns no slot (contexts.md §7).
- [binding] `review` and `ykb` are injected primaries outside `POOLED_BASES`, so pool routing and generated `<base>-<slot>` variants do not include them; `ykb` is the unattended non-pooled `build` variant with `question: deny`. — See `src/agents.ts`, `contexts.md` §22, §23 (verified 2026-12-02)
- `build` (default root agent) and `plan` are injected and may spawn pooled bases plus `basic` / `expert`; `explore-*` are read-only, `implement-*` may edit. `expert` requires an `ask` permission (user approval) to spawn; `basic` stays `allow`. `build` keeps `edit`/`write`/`bash` and delegates investigation. — See `src/agents.ts` (verified 2026-12-06)