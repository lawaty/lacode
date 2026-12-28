# Dispatch & Orchestration

Owns dispatch requests, ordered candidate attempts, startup evidence, bounded pre-progress retries, and durable worker receipts.

Dispatch must reconcile ambiguous starts before trying another candidate. Once meaningful progress is established, responsibility transfers to Worker Lifecycle. It must not automatically replace work that may already have changed files.
