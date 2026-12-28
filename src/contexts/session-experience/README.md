# Session Experience

Owns user-facing projections and controls over authoritative Worker Lifecycle state.

Implemented capabilities:
- A sorted worker timeline projection.
- Completion notifications delivered to parent sessions with transcript markers and retry reconciliation.
- Bounded preferences for notification enablement and output inclusion/size.
- Explicit `lacode_worker_control` pause/resume tool for LaCode-managed workers. Resume routes through Dispatch and continues the same task/session reference; native Task children remain under OpenCode's native controls.
- `lacode_status` tool exposes a bounded recent worker timeline, distinguishes native Task children, and shows the appropriate control surface.
- Plugin option `sessionExperience` controls notification enablement and bounded worker-output inclusion.

Start with:
- `domain/timeline.ts` and `domain/preferences.ts`.
- `application/create-worker-notification-service.ts`.
- `infrastructure/opencode/open-code-notification-runtime.ts` and `worker-control-tool.ts`.

Notification and timeline delivery never own worker truth. A failed notification is retried later; a failed pause is reported as pending and must be reconciled before resume.
