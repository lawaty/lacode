# Dispatch & Orchestration

Owns dispatch requests, ordered candidate attempts, startup evidence, bounded pre-progress retries, and durable worker receipts.

The public entry point is the custom `lacode_dispatch` tool; it does not shadow OpenCode's native `task` tool. Dispatch must reconcile ambiguous starts before trying another candidate. Once meaningful progress is established, responsibility transfers to Worker Lifecycle. It must not automatically replace work that may already have changed files.

Existing task IDs resume the same session and retain the original worker identity and context.
