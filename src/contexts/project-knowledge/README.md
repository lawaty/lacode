# Project Knowledge

Owns the runtime-agnostic Cartographer contract: six navigation maps, bounded vocabulary, source citations, provisional expiry, map validation, and project-change detection.

The OpenCode adapter injects a restricted context subagent and schedules it after root sessions become idle when source files changed. The adapter can also be invoked explicitly for initialize, update, or review. Only the six files under `.lacode/context/` are writable by the Cartographer.

Start with:
- `domain/map-contract.ts` — entry schema, budgets, vocabulary, validation, safe provisional expiry.
- `application/audit-project-knowledge.ts`, `maintain-project-knowledge.ts`, and `create-cartographer-scheduler.ts` — deterministic validation, lifecycle, and scheduling policy.
- `infrastructure/file-project-knowledge-repository.ts` — project-contained map persistence and citation resolution.
- `infrastructure/project-change-tracker.ts` — bounded source-change snapshot, excluding generated maps and payloads; batch acknowledgements preserve changes outside the completed Cartographer batch.
- `infrastructure/opencode/` — Cartographer prompt, explicit tool, dispatch/event adapters, and runtime-specific agent configuration.

Map content is a navigation index, never an archive or source of truth. A missing source is reported and preserved; it is not silently deleted.
