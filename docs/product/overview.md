# Product overview

## Product intent

LaCode is a personal developer-workflow extension for OpenCode. It makes agent-assisted development more dependable, controllable, economical, and understandable under real-world constraints: provider quotas, unreliable model availability, concurrent sessions, long-running work, and imperfect agent/tool behavior.

LaCode is a reliability and control layer around the developer's existing workflow. It should not become another opaque autonomous agent competing with the primary agent for authority.

## Audience

Individual developers who use OpenCode heavily, delegate work to subagents, operate multiple sessions, and need predictable behavior across model/provider limits and long-running tasks.

## Product promise

Ask the primary agent to delegate once. LaCode should handle candidate selection and bounded startup recovery, return a durable worker reference, preserve context through interruption, and make the work observable and controllable.

## Goals

1. **Reliability:** withstand provider errors, exhausted quotas, and worker stalls.
2. **Low orchestration overhead:** one clear delegation interface and one consolidated failure.
3. **Continuity:** stop and resume the same worker without losing its identity or context.
4. **Economy:** reserve expensive model capacity for work that benefits from it; use suitable lower-cost capacity for mechanical work.
5. **Control:** make pause, resume, cancellation, and automation boundaries explicit.
6. **Observability:** explain routing, dispatch, lifecycle, and recovery decisions.
7. **Maintainability:** small modules, clear ownership, explicit contracts, and behavior-focused tests.
8. **Useful project memory:** maintain concise, validated project knowledge that reduces repeated cold exploration.

## Non-goals

- Replacing OpenCode or supporting every coding-agent runtime.
- Building a generic autonomous software-engineering platform.
- Replacing primary-agent judgment about decomposition, correctness, or next steps.
- Automatically restarting arbitrary work after meaningful execution has begun.
- Ranking models by reasoning quality when available signals only measure operational suitability.
- Introducing distributed services, message brokers, or a generalized plugin framework.
- Creating a standalone presentation application. CLI/TUI and notifications are supporting interfaces.

## Product principles

- One source of truth for each concern.
- Fail explicitly; recover deliberately.
- Preserve worker identity and execution context.
- Prefer deterministic, explainable policies.
- Keep automation interruptible and user-visible.
- Treat existing behavior as evidence, not as an architectural constraint.
- Keep runtime-specific behavior at the OpenCode edge; keep project knowledge portable.
- Make complexity justify its maintenance cost.

## Success signals

- A delegation request produces a durable worker receipt or one actionable consolidated failure.
- Confirmed pre-start failures advance to another eligible candidate without duplicate workers.
- Once meaningful progress begins, dispatch does not launch a replacement for the same task.
- A stalled worker can be stopped and resumed with its identity/context intact.
- Concurrent workers respect capacity and paid-spend limits.
- The user can inspect and intervene in active work.
- Domain behavior is testable without OpenCode or a real model provider.
