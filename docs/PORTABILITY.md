# Portability

`lacode render` renders LaCode's instruction, agent, and command content for other coding agents from the canonical TypeScript constants. This document describes bucket 1 only: rendered instruction/agent/command artifacts.

## Scope

- **In scope:** the portable instruction model, rendered role/command documents, pointer files, marker/check behavior, and the `lacode render` CLI.
- **Out of scope:** OpenCode-only runtime features (pool routing/failover, cooldowns, `pool-recheck`, timeline reprocess, image tools, doctor/pool commands), MCP portability, and host-specific tool wiring.

The generated files are static artifacts. They do not make another agent behave like OpenCode's runtime; they give that agent LaCode's repository-context instructions, role prompts, and command templates in a format it can read.

## Quick start

Run from the repository root:

```sh
lacode render --all
```

Then commit the generated files. Other agents read them from the repository, so the rendered artifacts belong in version control.

Useful variants:

```sh
lacode render                       # list targets
lacode render --target claude-code  # render one target (repeatable)
lacode render --all --dry-run       # plan writes without touching the filesystem
lacode render --all --check         # verify rendered state without mutating files
lacode render --target codex --stdout
```

## Target table

| Target | Status | Files written | Capabilities | Degradation / notes |
| --- | --- | --- | --- | --- |
| `opencode` | supported | `.lacode/opencode/injected.json` (only when OpenCode is detected: `opencode.json`, `opencode.jsonc`, or `.opencode` in the render root) | export only (native plugin loads agent/command config) | Conditional adapter: emitted only when OpenCode is detected in the render root; otherwise skipped with `skip opencode (not detected: ...)` and no artifacts. Audit/transparency export. OpenCode still uses the config hook natively; do not import this file. Other targets are unaffected and render without detection files. |
| `claude-code` | supported | `.lacode/render/claude/instructions.md`; `CLAUDE.md` pointer line; `.claude/agents/lacode-{build,plan,review,ykb,explore,implement,context}.md`; `.claude/commands/lacode/{context-init,context-update,context-review}.md` | imports, subagents, commands, YAML frontmatter | Emits Claude-native agent/command files plus one `CLAUDE.md` `@`-import pointer line. Hooks/MCP are out of scope. |
| `codex` | supported | `.lacode/render/codex/AGENTS-lacode.md`; `AGENTS.md` pointer line | no imports, no subagents, no commands, no frontmatter | Roles/commands degrade to sections in the instructions document. Codex reads `AGENTS.md`; the pointer line is followed by the model, not guaranteed by the engine. |
| `copilot` | supported | `.github/instructions/lacode.instructions.md`; `.github/copilot-instructions.md` | no imports, no subagents, no commands, YAML frontmatter | Roles/commands degrade to sections. Both files are marker-gated LaCode-owned outputs; duplication is intentional (scoped instructions file + broad repo-wide fallback). |
| `antigravity` | experimental | `.lacode/render/antigravity/instructions.md`; `AGENTS.md` pointer line | no imports, no subagents, no commands, no frontmatter | Generic markdown fragment plus `AGENTS.md` pointer. Antigravity native format is unverified; verify before relying on it. |
| `generic` | supported | `.lacode/render/generic/instructions.md`; `AGENTS.md` pointer line | no imports, no subagents, no commands, no frontmatter | Roles/commands degrade to sections in the instructions document. |

## Per-target details

### `opencode`

- Writes `.lacode/opencode/injected.json` with a `<!-- lacode:render target=opencode schema=v1 -->` marker in `_lacodeRender`, plus the injected `agent` and `command` objects.
- This adapter is conditional: it is emitted only when OpenCode is detected in the render root (`opencode.json`, `opencode.jsonc`, or `.opencode`). When none of those exist, the target is skipped (`skip opencode (not detected: opencode.json, opencode.jsonc, .opencode)`), produces no artifacts, and does not affect the exit code. `--check` treats a skipped conditional target as clean (no missing/drift). Other (non-conditional) targets are unaffected and render without detection files.
- This is an export/audit artifact only. OpenCode loads LaCode natively through the plugin config hook; nothing needs to import the generated JSON.
- The export keeps canonical prompt text (it is not sanitized for external hosts).

### `claude-code`

- Writes `.lacode/render/claude/instructions.md` (marker-gated).
- Appends `@.lacode/render/claude/instructions.md` to `CLAUDE.md` only when that exact line is absent. It never rewrites other bytes in `CLAUDE.md`.
- Writes one role file per role: `.claude/agents/lacode-build.md`, `lacode-plan.md`, `lacode-review.md`, `lacode-ykb.md`, `lacode-explore.md`, `lacode-implement.md`, `lacode-context.md`.
- Writes one command file per portable command: `.claude/commands/lacode/context-init.md`, `context-update.md`, `context-review.md`.
- Setup: run `lacode render --target claude-code`, commit the generated files, and leave the rest of `CLAUDE.md` untouched.

### `codex`

- Writes `.lacode/render/codex/AGENTS-lacode.md` (marker-gated).
- Appends this exact pointer line to `AGENTS.md` only when absent:

  ```text
  Before each task, read and follow .lacode/render/codex/AGENTS-lacode.md (LaCode instructions for Codex).
  ```

- Codex has no `@import`; the pointer line is followed by the model, not guaranteed by the engine.
- Roles and commands degrade to sections inside the instructions document (no subagents/repo prompts).

### `copilot`

- Writes `.github/instructions/lacode.instructions.md` with YAML frontmatter containing `applyTo: "**"` and the LaCode render marker.
- Writes `.github/copilot-instructions.md` as the broad repo-wide fallback, also marker-gated.
- Both files contain the same full instructions content. The duplication is intentional: one file is the scoped instructions file, the other is the broad fallback.
- If an existing `.github/copilot-instructions.md` is unmarked, rendering refuses to overwrite it (exit 2). Merge or remove the conflict manually, or rerun with `--force` only when you intend to replace that file.
- Roles and commands degrade to sections in the instruction documents (Copilot has no repo-level subagents/slash commands in this render).

### `antigravity`

- Writes `.lacode/render/antigravity/instructions.md` (marker-gated).
- Appends this exact pointer line to `AGENTS.md` only when absent:

  ```text
  Before each task, read and follow .lacode/render/antigravity/instructions.md (LaCode instructions for Antigravity).
  ```

- Status is **experimental** because Antigravity's native instruction-file convention is unverified.
- The target currently renders a generic markdown fragment plus the cross-tool `AGENTS.md` pointer. Update the descriptor once the native path is confirmed.

### `generic`

- Writes `.lacode/render/generic/instructions.md` (marker-gated).
- Appends this exact pointer line to `AGENTS.md` only when absent:

  ```text
  Before each task, read and follow .lacode/render/generic/instructions.md (LaCode instructions for this agent).
  ```

- Roles and commands degrade to sections inside the instructions document.

### Pointer behavior (`AGENTS.md`)

`generic`, `codex`, and `antigravity` each append their own pointer line to `AGENTS.md`. When more than one of these targets is rendered, `AGENTS.md` contains one pointer line per rendered target. This is expected. Pointer lines are appended only when the exact line is absent; existing file bytes are otherwise left unchanged.

## Marker / safety contract

Rendered files are marker-gated. The marker format is:

```text
<!-- lacode:render target=<id> schema=v1 -->
```

Write planning (`--dry-run`, normal render, and `--check`) uses this contract:

- Missing file: writable (`write` / `missing`).
- Existing file whose content is already identical: skipped (`skip-current` / `current`).
- Existing marked file whose content differs: writable (`write` / `drift`).
- Existing unmarked file: refused (`refuse-unmarked` / `unmarked-conflict`) unless `--force`.

`--force` allows overwriting an existing unmarked file. It does not rewrite pointer targets; pointer handling only appends the exact pointer line when absent.

`--dry-run` plans writes and prints actions without mutating the filesystem. `--stdout` prints rendered content and pointer lines to stdout instead of writing files. `--check` performs no filesystem mutation and reports status for each selected target.

### `--check` statuses and exit codes

`--check` prints one status line per checked artifact/pointer as:

```text
<status> <absolute-path>
```

Statuses:

- `current` — file exists, is marker-gated, and matches the rendered content (or pointer line is already present).
- `drift` — file exists and is marker-gated, but content differs from rendered output.
- `missing` — expected file does not exist.
- `unmarked-conflict` — existing file is not LaCode-marker-gated.
- `pointer-missing` — pointer target file is missing the expected exact pointer line (or the pointer file is missing).

Exit codes:

- `0` — clean (`current` only).
- `1` — drift, missing, or pointer-missing.
- `2` — any unmarked conflict.

When statuses mix, unmarked conflict wins (`2`) over drift/missing/pointer-missing (`1`).

### CI example

```sh
lacode render --all --check
```

Use exit code `0` as the "rendered artifacts are current" gate. Exit `1` means regenerate/commit artifacts; exit `2` means a non-LaCode file collides with a target path and needs manual resolution.

## Adding a new target

1. Add a descriptor in `src/lib/render/targets/<id>.ts` implementing `RenderTarget`.
2. Export it from `src/lib/render/targets/index.ts` and add it to `TARGETS` with the CLI target id as the key.
3. Define capabilities (`imports`, `subagents`, `commands`, `frontmatter`) honestly.
4. Define artifacts with explicit `kind` and `policy` (`marker-gated` or `append-pointer`).
5. Implement `compose(model)` to emit `RenderFile[]` paths/content. Use `composeInstructionsDoc`/`composeRoleDoc`/`composeCommandDoc` and marker helpers where they fit.
6. Add setup notes and tests/fixtures for the generated paths and marker behavior.

Target ids are the keys accepted by `--target` and listed by `lacode render`.

## Verification status

The renderer implementation and fixture paths in this repository are the source of truth for what LaCode generates. External agent format semantics below are based on training-time knowledge and are **not verified** against current vendor docs in this change.

[VERIFY] Claude Code:
- [VERIFY] `CLAUDE.md` `@...` import syntax is loaded as intended.
- [VERIFY] `.claude/agents/*.md` frontmatter fields (`name`, `description`) and agent discovery/location are current.
- [VERIFY] `.claude/commands/lacode/*.md` command discovery, `$ARGUMENTS` handling, and subdirectory namespacing are current.

[VERIFY] Codex:
- [VERIFY] Codex reads `AGENTS.md` from the repository as assumed.
- [VERIFY] Codex has no `@import`/file-include mechanism equivalent to Claude Code's `CLAUDE.md` imports.

[VERIFY] Copilot:
- [VERIFY] `.github/instructions/*.instructions.md` files are discovered and `applyTo` YAML semantics are current.
- [VERIFY] `.github/copilot-instructions.md` is loaded as broad repo-wide instruction context and any enablement/settings requirements are current.

[VERIFY] Antigravity:
- [VERIFY] The entire Antigravity instruction/subagent/command format and file locations.

Antigravity is **experimental**. These external format checks must be confirmed against current vendor documentation before relying on the generated Antigravity/Copilot/Claude/Codex-specific conventions in production workflows.

## OpenCode parity notes

- OpenCode native behavior is unchanged: LaCode still injects agents/commands through the OpenCode config hook.
- The `opencode` render target is export/audit only (`.lacode/opencode/injected.json`), emitted only when OpenCode is detected in the render root (`opencode.json`, `opencode.jsonc`, or `.opencode`); it is not imported by OpenCode.
- External rendered instructions always include the critique section. (OpenCode runtime prompt-critique is opt-in; rendered external instructions do not depend on that runtime toggle.)
- External role prompts are sanitized: the OpenCode pool-unavailable section is removed; lines mentioning pool mechanics (`pooled`, `pool`, `slots`, `cooldowns`, `quota`, `standby`, `last-resort`, `failover`, `rate limit`, `ceiling`) are removed; `@basic` becomes `the default agent`; `@expert` / `` `expert` `` becomes `the expert agent`; `Free Via Zen` is removed.
- The hidden `instructions` agent is not rendered.
- OpenCode runtime soft rules injected by the agent builder are not part of the portable rendered role prompt source.
- Embedded headings are demoted so rendered Markdown nests correctly (prose sections H1→H3 under `##`; role prompt H1→H4 under `### Role:`).

## OpenCode-only features (not rendered)

The rendered instruction documents include an `## OpenCode-only features (not rendered)` section with these entries:

- `agent-instructions` — hidden OpenCode-only writer.
- `lacode-doctor` — diagnoses pool/gateway, runs in caller agent.
- `pool` — modifies per-machine pool config, not portable.
- `pool-recheck` — probes pool now, not portable across runs.
- `reprocess-timeline` — rebuilds session timeline, not portable.

## Gitignore guidance

Commit rendered artifacts because other coding agents read them from the repository. Do not ignore `.lacode/render/`, `.claude/agents/lacode-*.md`, `.claude/commands/lacode/`, `.github/instructions/lacode.instructions.md`, or a marker-managed `.github/copilot-instructions.md` if you rely on those targets.

`.lacode/context/` stays ignored/local per the repository context system; it is not a portability render artifact. Rendered targets now carry a `## Map maintenance` section that tells the agent how the shared `.lacode/context/` map is maintained in that environment (OpenCode: automatic hook + `context` subagent; Claude Code: delegate to the `lacode-context` subagent after file-changing tasks; Codex/Copilot/Antigravity/generic: instruction-driven — the primary agent maintains the map itself, silently, following the embedded `context` role).
