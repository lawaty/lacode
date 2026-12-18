---
description: "Bootstrap the repository context map (.lacode/context/) via the context agent."
---

<!-- lacode:render target=claude-code schema=v1 -->

Run this with the `lacode-context` subagent; its system prompt contains the procedures referenced below.

Bootstrap the repository context map.

If `.lacode/context/` already exists, do NOT start over — verify and refresh
it in place (correct stale entries, fill gaps) using the review procedure in
your system prompt.

If `.lacode/context/` does not exist but `.opencode/context/` does, move the legacy map there first (the map was renamed, not lost) and treat this as an incremental update of the moved map — preserve and re-verify its entries rather than starting over.

Otherwise follow the bootstrap procedure in your system prompt: progressive
exploration (README → existing docs → manifests → top-level structure → build
and framework config → entry points → selective source), then write the five
navigation files inside their line budgets, using the entry schema (provenance
marker, rule of at most three lines, `— See <path>[ §Section] (verified
YYYY-MM-DD)`), plus vocab.md as a bounded dictation vocabulary — a single
`# Vocabulary` heading with at most 40 `- term` lines and no explanations,
links, or nested bullets.

Remember: write conclusions, not inventories. Point at the project's existing
documentation instead of restating it. Run the drift pass and report a
contradiction rather than silently choosing a side.

Report what you created or updated, what you deliberately left out, and
anything that contradicts the code or existing docs.
