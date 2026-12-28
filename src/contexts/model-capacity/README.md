# Model Capacity

Owns model candidates, provider/account quota buckets, availability evidence, weighted capacity claims, cooldowns, and paid-slot admission.

Model identity is not quota identity. Preserve ordinary, standby, and paid last-resort ordering without introducing unnecessary tier abstractions. Paid admission is not a lifetime spend ceiling.

The feature owns:
- Domain policies for slot parsing, routing, shared quota, and rolling paid-reserve accounting.
- Application coordination for claim/release, cooldown, paid usage, and safe slot replacement.
- File persistence, cached OpenCode provider/catalog availability, worker-failure attribution, config resolution, and live pool watching.

Claims are global across OpenCode sessions for the same LaCode state directory. Slot changes are deferred while a live claim references the old slot definition.
