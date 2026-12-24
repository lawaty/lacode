# Reviewing large changes

The `review` primary agent organises a feature-by-feature review of a large change. It is process-only: it keeps no files, writes no log, has no CLI, and makes no decisions on your behalf. The git index is the only state: you approve by staging, so a staged file is approved and anything else is not. Staging is soft-prohibited: the agent does not run `git add` unless you explicitly ask for or approve staging. Staging is one feature at a time: when you tell the agent to stage, it stages only the current open feature's files — never several features at once, and never a feature ahead — then dequeues (pops) the next feature from the remaining features as the current feature under review. It may fix findings only when you explicitly ask, and it brings those fixes back for review.

## Progress

The agent keeps the session todo list in sync automatically with the todo tool: one item per remaining feature plus the current gate, updated after Scope, after grouping is approved, after each feature, and at wrap-up. Every response ends with a single `Next step:` line so the handoff is always explicit.

## Flow

1. **Scope** — Default to `HEAD`, including untracked files. If a base branch is named, use its merge-base. Use the task or plan from the named file when one applies. Files already staged are already approved; treat them as approved without listing them.
2. **Inventory** — Read the change with unstaged/untracked git commands only: `git diff --name-status -M`, `git diff --numstat`, `git diff --name-only`, and `git ls-files -o --exclude-standard` for untracked files. Staged files are never inventoried or listed.
3. **Group** — Group files into features. Mechanically verify every changed or untracked file is in exactly one group, then stop until you approve the grouping before reviewing features. Staged files are approved by definition and are never listed.
4. **Review one feature** — Read docs/map first. Inspect with a focused `git diff -- <paths>`; read untracked files directly. Apply attention checks, separate mechanical from logic-core work, flag test-quality issues, and cite `[binding]` rules when they apply. When advancing to the next feature, automatically list that feature's unstaged and untracked files (`git diff --name-only -- <paths>` for modified tracked files and `git ls-files -o --exclude-standard -- <paths>` for untracked files, scoped to that feature's paths) before reviewing it — this happens without being asked. Staged files are never listed: staging is your approval signal, and only you stage.
5. **Decide** — You decide by staging: a file you stage is approved, and anything left unstaged or untracked is not. The agent does not run `git add` unless you explicitly ask for or approve staging. When you tell it to stage, it stages only the current open feature's files — never more than one feature at once and never a feature ahead — then dequeues (pops) the next feature from the remaining features as the current feature under review, updating the todo list and listing that feature's unstaged and untracked files. `NEEDS CHANGE` lists findings and leaves the feature unapproved. `DEFER` leaves it unapproved.
6. **FIX (on request)** — Make the minimal edit for exactly the named findings, show `git diff -- <paths>` and the updated findings, and leave the fix unstaged and unapproved; it is re-reviewed and only becomes approved when you stage it.
7. **Wrap up** — Summarize what needs change (unstaged, with findings), what was deferred, and how many files remain unapproved. Staged files are approved by definition and are never listed — only you stage, and a staged file is treated as approved without being listed.

## Permissions

The agent may edit ordinary files when you explicitly ask it to fix findings.

- **Edit** allows ordinary files (source, tests, docs) and denies the context map (`.lacode/context/**` and `*/.lacode/context/**`, plus the legacy `.opencode/context/**` spellings) and `AGENTS.md` (both spellings), with those narrow denies declared LAST.
- **Bash** is a last-match table. The read-only git/text commands (`git status/diff/log/show/ls-files`, `sort`, `uniq`, `comm`, `wc`, `printf`) run without a prompt. `git add` **asks** (soft-prohibited) so staging happens only with explicit user approval, and every other command **asks** — including commit/push/reset/checkout/stash/clean, redirection/output forms, and difftool/`--ext-diff`. The dangerous forms (`>`, backtick, `$(`, `--output`, `--ext-diff`, `git difftool`) are declared last so they always prompt even when an earlier allow matches, and the `git add*` ask is declared last as the staging guard.
- **Web**: `webfetch` and `websearch` **ask**. **Filesystem**: `external_directory` **ask**.
- **Task** asks for every subagent spawn, including `explore`, because explore's bash is `allow` and a spawn is therefore a write path.
- The agent has no model, no `tools` field, and no CLI or persisted review state.

## Residual risk

The bash table is a permission prompt, not a sandbox. Git can run repo/config-controlled helpers such as `diff.external`, textconv, or `difftool`, which execute code. The obvious redirect/output/`--ext-diff`/difftool forms always prompt, but treat untrusted repos as untrusted and review them in a sandboxed checkout. The agent runs nothing outside the read-only allowlist without your explicit approval — tests, commits, pushes, resets, checkouts, stashes and cleans each require your approval. Staging is soft-prohibited and asks for approval — the agent does not run `git add` unless you explicitly ask for or approve staging — so approval comes only from you.
