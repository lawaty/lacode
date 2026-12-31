# Architecture decisions overview

LaCode's direction is guided by a small set of durable choices:

- OpenCode is the supported runtime; project knowledge remains portable.
- The codebase is a feature-first modular monolith.
- Development is model-first and test-driven.
- Dispatch retries only confirmed startup failures; recovery after handoff belongs to Worker Lifecycle.
- Model scoring measures operational suitability, not intelligence.
- Provider quota topology informs pool construction, while cooldown remains slot/model-specific.
- Operational evidence may improve future allocation, but adaptive policy must be evidence-based and confidence-aware.
- Persistence should remain as small as possible while meeting restart and concurrency guarantees.

The detailed decisions, constraints, and rationale are maintained in the [design-decision reference](../reference/design-decisions.md).
