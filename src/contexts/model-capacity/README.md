# Model Capacity

**Operational telemetry ownership:** Model Capacity owns the durable statistics and quota-window evidence used to evaluate model/provider capacity and adapt pool selection. Worker Lifecycle remains the authority for worker state and reports attributed terminal run facts through an application-facing port; it does not own Model Capacity's aggregates.

Owns model candidates, provider/account quota buckets, availability evidence, weighted capacity claims, cooldowns, and paid-slot admission.

Model identity is not quota identity. Provider quota topology (provider-wide shared, per-model, grouped, or unknown) is used only to construct a diverse pool and estimate independent capacity. Runtime availability, benching, quarantine, strike escalation, and cooldown are slot-specific when a LaCode slot identity is available. Root/pinned sessions without one retain model-scoped diagnostic evidence, but that evidence does not automatically disable configured pool slots. A rate limit on one slot never automatically cools sibling slots merely because they share a quota domain. Preserve ordinary, standby, and paid last-resort ordering without introducing unnecessary tier abstractions. Paid admission is not a lifetime spend ceiling.

The feature owns:
- Domain policies for slot parsing, routing, shared quota, rolling paid-reserve accounting, and model/provider/bucket operational statistics.
- Application coordination for claim/release, cooldown, paid usage, safe slot replacement, and durable operational telemetry.
- File persistence, cached OpenCode provider/catalog availability, worker-failure attribution, config resolution, and live pool watching.

Claims are global across OpenCode sessions for the same LaCode state directory. Slot changes are deferred while a live claim references the old slot definition.


## Operational learning

Model Capacity persists deduplicated terminal execution observations and separate rate-limit events at three levels: model, provider, and shared quota bucket. It tracks worker-run outcomes, available input/output tokens, duration, and the amount of work processed between rate-limit events. The optional user-intervention field exists in the domain contract but is not yet populated by runtime instrumentation. Shared-bucket windows include per-model contributions so a provider-wide limit is not misrepresented as independent model capacity.

These statistics are durable evidence for the adaptive candidate scorer and future weight calibration. OpenCode Go and OpenCode free are initial preference hypotheses, not hard-coded quota multipliers. Worker-run completion/failure and rate-limit events feed the telemetry store, and `lacode_pool_stats` exposes completion-rate and token observations. Token usage depends on available OpenCode message data; missing usage is recorded as zero and is not billing-grade accounting. These are worker-run metrics, not end-to-end parent-task quality metrics. Confidence-shrunk reliability estimates combine model-specific outcomes with provider-only history. Rate-limit capacity evidence is read from the candidate model’s declared quota domain, so a model with an independent per-model limit does not inherit a sibling model’s throughput. These confidence-aware signals feed candidate ranking. The current scorer adapts candidate order with a small confidence-aware exploration bonus, but deliberately leaves provider weights and parallel ceilings policy-controlled; weight calibration, exploration controls, and task-class-aware learning remain follow-up work. The statistics must never override hard availability, quota, concurrency, exclusion, or paid-admission constraints.


## Quota topology versus cooldown

Quota topology is a pool-builder input, not a runtime cooldown scope. The provider quota manifest at `~/.config/lacode/providers.json` (or `$XDG_CONFIG_HOME/lacode/providers.json`) declares shared, per-model, or grouped quota domains. Unknown topology is treated as shared when allocating slots. Automatic pool construction consumes this manifest together with connected-provider catalogue metadata and operational statistics. When no manual pool is configured, the plugin scans and refreshes every 15 minutes by default. The generated slot table is persisted through the model-capacity repository transaction; manual plugin options and pool files take precedence.

At runtime, each slot retains its own availability and cooldown evidence. Rate limits are attributed to the actual model/slot that encountered them. Sibling slots are not automatically benched, quarantined, or cooled because of shared quota membership. If later authoritative provider evidence proves a broader outage, that requires a separate explicit availability policy—not an implicit side effect of quota topology.
