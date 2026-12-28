# LaCode — Product Overview

**Status:** Working product definition  
**Audience:** Individual developers using OpenCode  
**Last updated:** 2026-12-28

## 1. Product intent

LaCode is a personal developer-workflow extension for OpenCode. It makes agent-assisted software development more dependable, controllable, economical, and understandable under real-world constraints: unreliable model providers, shared quotas, long-running work, concurrent sessions, and imperfect agent/tool behavior.

LaCode is not intended to become a generic autonomous software-engineering platform. Its value comes from solving the practical gaps around the OpenCode workflow the developer already uses.

The product should feel like a reliable control layer around agent work—not another opaque agent that competes with the primary agent for authority.

## 2. The problems we are solving

### 2.1 Unreliable model and provider availability
- Models can exhaust quotas, hit rate limits, become temporarily unavailable, or degrade.
- Multiple model IDs may consume the same provider/account quota.
- A model can be reachable yet unsuitable because of context limits, latency, output limits, or repeated operational failures.
- A dispatch attempt should not require the primary agent to manually retry candidate models one tool call at a time.

### 2.2 Stalled or pathological agent work
- Agents can become stuck, repeat low-value tool calls, or make no meaningful progress.
- A task may need to be stopped without discarding its session, transcript, or resumable context.
- Recovery must distinguish a failure to start from a worker that started and later stalled. Retrying the former can be safe; blindly restarting the latter can duplicate work and cause conflicting edits.

### 2.3 Excessive orchestration burden
- The primary agent should express intent once and delegate through a stable interface.
- LaCode should own mechanical routing, dispatch attempts, lifecycle observation, and operational bookkeeping.
- The primary agent remains responsible for reasoning, task decomposition, and deciding what to do with worker results.

### 2.4 Poor visibility and control
- Concurrent work needs understandable status, history, and notifications.
- Pause, resume, cancellation, and remote-session awareness should be reliable and discoverable.
- Operational state must be observable enough to explain why a model was selected, why a dispatch failed, and what happened to a worker.

### 2.5 Complexity and maintenance drag
- The existing implementation accumulated behavior around OpenCode limitations and workarounds.
- Features should have explicit ownership, contracts, and tests.
- We should preserve useful behavior, not preserve accidental architecture or historical implementation choices.

## 3. Product goals

1. **Reliability:** predictable behavior through provider failures, quota exhaustion, and worker stalls.
2. **Low orchestration overhead:** one clear delegation request, bounded internal retries, consolidated failure.
3. **Context preservation:** stopping work must not casually destroy the information needed to resume it.
4. **Economical execution:** use suitable lower-cost capacity for mechanical work while preserving stronger capacity for work that needs it.
5. **User control:** clear pause, resume, abort, and notification behavior.
6. **Observability:** explain routing, lifecycle, and recovery decisions.
7. **Maintainability:** small modules, explicit domain rules, stable contracts, and automated tests.
8. **Usability:** sensible defaults and minimal configuration burden.

## 4. Non-goals

- Replacing OpenCode or supporting every agent runtime.
- Becoming a general-purpose autonomous coding platform.
- Replacing the primary agent's judgment with rigid orchestration policy.
- Automatically restarting arbitrary work after meaningful execution has begun.
- Optimizing model selection solely for benchmark intelligence; the pool primarily manages operational suitability and capacity.
- Building a presentation-heavy application. LaCode is a plugin with CLI/TUI and notification surfaces where needed.
- Abstracting every OpenCode concept behind a framework before there is a real second runtime.

## 5. Product principles

- **One source of truth per concern.** Avoid duplicated lifecycle, quota, or task state.
- **Fail explicitly, recover deliberately.** No silent infinite retry loops.
- **Preserve identity and context.** Every delegated unit of work needs a durable reference.
- **Prefer deterministic policy.** Model selection and retry decisions should be explainable and testable.
- **Keep the human in control.** Automation must be interruptible and transparent.
- **Make complexity earn its place.** Introduce abstractions only when they protect a real invariant or simplify a use case.
- **OpenCode-specific at the edge.** Runtime integration may be OpenCode-specific; reusable knowledge and project context should remain portable.
- **Behavior over implementation compatibility.** Existing features are candidates for reuse after their behavior and value are validated.

## 6. Product success signals

- A primary agent can request delegation once and receive either a durable worker receipt or one consolidated, actionable failure.
- Startup failures advance to the next eligible candidate without duplicate work.
- Once a worker has made meaningful progress, LaCode does not silently launch a replacement for the same task.
- A stalled worker can be stopped and resumed with its session identity and context intact.
- Concurrent work respects capacity and paid-spend limits.
- The user can understand active work and intervene without losing task history.
- Core domain behavior can be tested without starting OpenCode or calling a real model provider.
