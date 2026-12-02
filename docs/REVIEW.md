# Reviewing large changes

The `review` primary agent organises a feature-by-feature review of a large change. It is process-only: it keeps no files, writes no log, has no CLI, and makes no decisions on your behalf. The git index is the only state — a staged file is approved. It may fix findings only when you explicitly ask, and it brings those fixes back for review.

## Flow

1. **Scope** — Default to `HEAD`, including untracked files. If a base branch is named, use its merge-base. Use the task or plan from the named file when one applies. Note pre-staged files before the review starts.
2. **Inventory** — Read the change with the four git commands from the prompt: `git status --porcelain`, `git diff --name-status -M`, `git diff --numstat`, and `git ls-files -o --exclude-standard`.
3. **Group** — Group files into features. Mechanically verify every changed or untracked file is in exactly one group, then stop for approval before reviewing features.
4. **Review one feature** — Read docs/map first. Inspect with a focused `git diff -- <paths>`; read untracked files directly. Apply attention checks, separate mechanical from logic-core work, flag test-quality issues, and cite `[binding]` rules when they apply.
5. **Decide** — `APPROVE` stages exactly that feature's paths with `git add -- <paths>`, never `-A`, `-u`, or `.`. `NEEDS CHANGE` lists findings without staging. `DEFER` leaves the feature unstaged.
6. **FIX (on request)** — Make the minimal edit for exactly the named findings, show `git diff -- <paths>` and the updated findings, and leave the fix unstaged. The fix is re-reviewed and approved like any other change.
7. **Wrap up** — Summarize what was approved, what needs change, and what was deferred.

## Permissions

The agent may edit ordinary files when you explicitly ask it to fix findings.

- **Edit** allows ordinary files (source, tests, docs) and denies the context map (`.opencode/context/**` and `*/.opencode/context/**`) and `AGENTS.md` (both spellings), with those narrow denies declared LAST.
- **Bash** is a last-match table. The read-only git/text commands (`git status/diff/log/show/ls-files`, `sort`, `uniq`, `comm`, `wc`, `printf`) run without a prompt. `git add -- <paths>` **asks**, and every other command **asks** — including commit/push/reset/checkout/stash/clean, redirection/output forms, difftool/`--ext-diff`, and `git add -- .`, `-A`, `-u`. The dangerous forms (`>`, backtick, `$(`, `--output`, `--ext-diff`, `git difftool`, `git add -- .`/`-A`/`-u`) are declared last so they always prompt even when an earlier allow matches.
- **Web**: `webfetch` and `websearch` **ask**. **Filesystem**: `external_directory` **ask**.
- **Task** asks for every subagent spawn, including `explore`, because explore's bash is `allow` and a spawn is therefore a write path.
- The agent has no model, no `tools` field, and no CLI or persisted review state.

## Residual risk

The bash table is a permission prompt, not a sandbox. Git can run repo/config-controlled helpers such as `diff.external`, textconv, or `difftool`, which execute code. The obvious redirect/output/`--ext-diff`/difftool forms always prompt, but treat untrusted repos as untrusted and review them in a sandboxed checkout. The agent runs nothing outside the read-only allowlist without your explicit approval — tests, commits, pushes, resets, checkouts, stashes and cleans each require your approval.
