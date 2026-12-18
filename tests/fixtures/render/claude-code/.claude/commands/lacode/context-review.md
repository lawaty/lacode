---
description: "Audit .lacode/context/ for staleness, contradictions, excess size, duplication, and missing entry points."
---

<!-- lacode:render target=claude-code schema=v1 -->

Run this with the `lacode-context` subagent; its system prompt contains the procedures referenced below.

Context review.

Follow the review procedure and entry schema in your system prompt. Everything
outside `.lacode/context/` is read-only for this run. Do not modify source
code under any circumstances.
If `.lacode/context/` does not exist but `.opencode/context/` does, read the legacy map as fallback (it is the pre-rename home; move it to `.lacode/context/` first if you need to fix entries).

Audit the context files for:

- schema — every entry has one provenance marker, at most three lines, a
  pointer, and a `(verified YYYY-MM-DD)` date
- budget — every file is within its non-blank-line cap; consolidate rather
  than exceed it
- stale information — verify claims against the actual code and the cited page
- contradictions between context files, or between the map and a page — mark
  `[disputed]` and report both sides; never silently prefer one
- dangling pointers — every cited path and §section must exist
- unarchived content — an entry with no source in the tree; report it and keep
  it, because it may be the only copy
- restatement — a table, a fenced block, or a long verbatim span copied from a
  page
- duplicated information — one canonical place per fact; link to the
  project's own docs rather than restating them
- missing canonical entry points for significant subsystems
- unsupported assumptions — anything that is not `[binding]` or `[disputed]`
  should be `[provisional]`
- vocab.md — a single `# Vocabulary` heading, at most 40 terms, one `- term`
  per line, with no explanations, links, dates, or nested bullets

Fix what you find in `.lacode/context/` only, then report: findings, fixes,
and anything you could not verify.
