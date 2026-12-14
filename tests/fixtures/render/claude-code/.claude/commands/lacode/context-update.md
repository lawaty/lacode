---
description: "Incrementally update .opencode/context/ after recent work via the context agent."
---

<!-- lacode:render target=claude-code schema=v1 -->

Run this with the `lacode-context` subagent; its system prompt contains the procedures referenced below.

Incremental context update.

Focus: $ARGUMENTS

If no focus was given, establish the recent work yourself (git status, git
diff, git log) and start from those changed files plus their immediate
architectural neighborhood.

Follow the incremental-update procedure in your system prompt: update a
navigation context file only if this work introduced or revealed information that will
materially help future agents — a new boundary or module, a new or moved
canonical entry point, a changed workflow, a new convention, an architectural
decision, a new dependency between subsystems, a renamed or moved subsystem,
or an invariant not yet recorded.

Also ensure `.opencode/context/vocab.md` exists; create it if missing, and refresh it only when project terminology or names changed (keep it within the 40-term `- term` cap) — do not touch it for unrelated code edits. Do not edit documentation just because source files changed. No
timestamp-only edits. If nothing material changed and vocab is already current, make no edits and report
"no update needed".

Every new or changed entry uses the schema in your system prompt and stays
under the file's line budget. If a file is already over budget, consolidate
before adding.
