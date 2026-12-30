# Model Capacity

**Operational telemetry ownership:** Model Capacity owns the durable statistics and quota-window evidence used to evaluate model/provider capacity and adapt pool selection. Worker Lifecycle remains the authority for worker state and reports attributed terminal run facts through an application-facing port; it does not own Model Capacity's aggregates.

Owns model candidates, provider/account quota buckets, availability evidence, weighted capacity claims, cooldowns, and paid-slot admission.

Model identity is not quota identity. Preserve ordinary, standby, and paid last-resort ordering without introducing unnecessary tier abstractions. Paid admission is not a lifetime spend ceiling.

The feature owns:
- Domain policies for slot parsing, routing, shared quota, rolling paid-reserve accounting, and model/provider/bucket operational statistics.
- Application coordination for claim/release, cooldown, paid usage, safe slot replacement, and durable operational telemetry.
- File persistence, cached OpenCode provider/catalog availability, worker-failure attribution, config resolution, and live pool watching.

Claims are global across OpenCode sessions for the same LaCode state directory. Slot changes are deferred while a live claim references the old slot definition.


## Operational learning

Model Capacity persists deduplicated terminal execution observations and separate rate-limit events at three levels: model, provider, and shared quota bucket. It tracks worker-run outcomes, available input/output tokens, duration, and the amount of work processed between rate-limit events. The optional user-intervention field exists in the domain contract but is not yet populated by runtime instrumentation. Shared-bucket windows include per-model contributions so a provider-wide limit is not misrepresented as independent model capacity.

These statistics are durable evidence for a later adaptive selector. OpenCode Go and OpenCode free are initial preference hypotheses, not hard-coded quota multipliers. Worker-run completion/failure and rate-limit events feed the telemetry store, and `lacode_pool_stats` exposes completion-rate and token observations. Token usage depends on available OpenCode message data; missing usage is recorded as zero and is not billing-grade accounting. These are worker-run metrics, not end-to-end parent-task quality metrics. Confidence-aware capacity estimation, exploration, and adaptive pool refresh remain separate follow-up work. The statistics must never override hard availability, quota, concurrency, exclusion, or paid-admission constraints.
