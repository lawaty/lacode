# Configuration

LaCode does not ship invented model IDs or a hard-coded account-specific pool. When no manual pool is configured, connected-provider discovery builds a free-model pool automatically; manual model configuration always takes precedence.

## Model pool

By default LaCode reads:

1. `~/.config/lacode/pool.txt`
2. `~/.config/lacode/pool.json` if the text file is missing or contains no usable slots.

A `models` plugin option takes precedence over both files. An explicit `modelsFile` option short-circuits the default search.

### Text format

```text
provider/strong-model 2 b:shared-provider
provider/fast-model 1 c:200000 tpm:50000
# standby
provider/standby-model 1 b:shared-provider
provider/paid-model 1 lastResort in:2.5 out:10
```

- The first token is the exact `provider/model-id`.
- A numeric token sets weight.
- `b:` groups models that share a provider quota bucket.
- `c:` sets the context window; `tpm:` sets the TPM capacity; `ceil:` sets the slot's soft concurrent-claim ceiling.
- `# standby` or `[standby]` begins the standby section.
- `lastResort` marks a paid last-resort slot.
- `in:` and `out:` are input/output USD prices per million tokens for measured paid usage.

Standby slots are considered only after ordinary primary capacity is unavailable. Paid last-resort slots are considered only after primary and standby capacity are unavailable.

### JSON format

```json
{
  "slots": [
    { "model": "provider/strong-model", "weight": 2, "bucket": "shared-provider" },
    { "model": "provider/fast-model", "weight": 1, "context": 200000, "tpm": 50000 },
    { "model": "provider/paid-model", "lastResort": true, "paidInput": 2.5, "paidOutput": 10 }
  ],
  "standbySlots": [
    { "model": "provider/standby-model", "weight": 1 }
  ]
}
```

Use one `slots` property containing all ordinary and last-resort slots; the example above is illustrative of the available fields. `fallbackSlots` remains accepted for compatibility but is deprecated.

Pool changes are watched and applied live. A slot cannot be changed while an active worker holds its claim; the update is deferred until claims drain.



## Automatic pool discovery and refresh

When no manual pool is configured, LaCode automatically builds a primary pool from the connected OpenCode provider catalogue. This is enabled by default; set:

```json
{ "poolBuilder": { "enabled": false } }
```

to disable automatic discovery. A manual `models` option, `modelsFile`, `pool.txt`, or `pool.json` always takes precedence. If a manual pool file appears while LaCode is running, the automatic builder stops and the manual pool takes over.

The builder refreshes every 15 minutes by default. Override the cadence and slot count, or exclude exact model IDs, with:

```json
{ "poolBuilder": { "intervalMs": 900000, "poolSize": 14, "excludedModels": ["provider/model-id"] } }
```

The initial policy applies a provisional operational-suitability floor of 55/100, then prioritizes up to roughly eight concurrent Go capacity units (weight 4 per independent Go model), then up to eight units across other providers (normally weight 1–2), and keeps OpenCode free models at the end (weight 3). Provider quota topology limits allocation: unknown providers are treated as sharing one provider-wide quota domain, while additional model slots require an explicit per-model or grouped declaration. The built-in OpenCode Go and OpenCode policies can be overridden in `providers.json`.

Only models whose catalogue explicitly reports zero input and output cost enter the ordinary automatic pool. Paid models remain outside this path; paid last-resort admission stays explicit. Discovery uses the OpenCode catalogue and existing telemetry; it does not send benchmark prompts or spend tokens to probe models.

Model scores combine text/tool suitability metadata, context/output capacity, confidence-shrunk completion reliability, and observed token/task throughput before rate limits within each declared quota domain. Unknown rate-limit capacity starts neutral rather than being guessed. As real task outcomes accumulate, confidence increases and model order within provider-diversity constraints can improve. This is an operational suitability estimate, not a coding-intelligence benchmark.

A failed or incomplete catalogue scan, an empty candidate set, or a pool replacement blocked by active claims leaves the last healthy pool intact. These unsuccessful refreshes retry after one minute; successful refreshes return to the configured 15-minute cadence. A successful replacement is committed through the model-capacity state repository's atomic transaction.

## Paid last-resort admission

`paidReserve` is an admission allowance in cents per paid slot per rolling hour. The default is 5 cents per paid slot. Set it to `0` or `false` to disable paid admission, or provide a positive numeric value.

This is not a lifetime spend cap or a global dollar ceiling. Actual token usage is charged incrementally when model attribution and slot prices are available; when usage cannot be measured, LaCode uses the configured conservative per-slot allowance.

## Worker watchdog

The optional `watchdog` object overrides positive millisecond policy values:

| Setting | Default |
|---|---:|
| `intervalMs` | 30,000 |
| `minimumAgeMs` | 300,000 |
| `silentIdleMs` | 180,000 |
| `noProgressMs` | 600,000 |
| `maxRunMs` | 7,200,000 |

Active tool calls suppress silence and no-progress alarms while legitimate tool work is in flight, but they do not bypass the absolute `maxRunMs` ceiling. Action recurrence and failure recurrence are independent of this time-based watchdog.

## Cartographer

Cartographer is enabled by default and runs after root sessions become idle when source files changed or the map audit finds problems. Set:

```json
{ "cartographer": { "enabled": false } }
```

LaCode injects a dedicated `lacode-context` subagent with read access to project source and write access only to `.lacode/context/`. Credential files, private keys, SSH/AWS stores, OpenCode configuration, and common secret-file patterns are denied to both read and grep. If the project already defines that reserved agent name, LaCode preserves the user's definition and disables automatic/manual Cartographer runs rather than weakening its permissions.

The `lacode_context` tool supports explicit `initialize`, `update`, and `review` modes.

## Session Experience

```json
{
  "sessionExperience": {
    "notifications": true,
    "includeWorkerOutput": true,
    "maxOutputCharacters": 16000
  }
}
```

Notification output is capped at 64,000 characters. The defaults enable parent notifications and include a bounded worker-output excerpt.

## Permission policy

YOLO mode is opt-in. Configure it in the LaCode plugin options:

```json
{ "permissionPolicy": { "yolo": true } }
```

The legacy top-level `yolo` option remains accepted. When enabled, LaCode auto-approves `ask` decisions only for the designated filesystem and shell permission kinds (`read`, `glob`, `grep`, `list`, `edit`, `write`, `apply_patch`, `external_directory`, and `bash`). Explicit `deny` rules remain denied. Decision-making permissions such as `task`, `question`, `webfetch`, and `websearch` continue to ask. The preference is read at the permission boundary, so toggling it does not leave mutated in-memory permission rules behind. YOLO is not a blanket permission bypass.

## Agent modes

LaCode provides two primary agents in addition to Cartographer:

- `ykb`: autonomous primary agent for unattended work. It does not ask for clarification and makes conservative, reversible decisions, but it does not override runtime permission policy or explicit user constraints.
- `review`: feature-by-feature review organizer. The user retains approval authority; staging is the approval signal, and LaCode does not stage files without explicit instruction.

Existing user-defined agents with these names are preserved.

## SSH and remote desktop integration

When LaCode runs on a remote host, it can deliver worker-completion notifications to the local desktop and can request a clipboard image through a restricted SSH forced command.

On the remote host, create `~/.config/opencode/remote.env` with:

```dotenv
OC_LOCAL_USER=desktop-user
OC_LOCAL_HOST=desktop-host
OC_NOTIFY_KEY=/home/remote-user/.ssh/lacode_notify
OC_TUNNEL_PORT=10022
```

Set `OC_LOCAL_HOST` when the desktop is directly reachable. Otherwise omit it and establish the SSH reverse-forward on `OC_TUNNEL_PORT` (default 10022); LaCode connects to `desktop-user@localhost`.

The remote host must already trust the desktop host key in its `known_hosts` file; LaCode uses strict host-key checking. On the desktop, install the `lacode-remote-receiver` executable as an SSH forced command in the dedicated key's `authorized_keys` entry. Keep OpenSSH's `restrict` option enabled. The forced command must invoke the receiver executable, not a shell wrapper that evaluates `SSH_ORIGINAL_COMMAND`. The receiver accepts only the fixed `clipboard-image` verb or a validated base64url notification payload; it never evaluates remote command text.

Clipboard reads on the desktop are disabled by default. To opt in, add this to the desktop's `~/.config/opencode/receive.env`:

```dotenv
LACODE_RECEIVE_CLIPBOARD=1
LACODE_IMAGE_MAX_BYTES=4194304
# Optional desktop-session environment for notifications/clipboard tools:
DISPLAY=:0
WAYLAND_DISPLAY=wayland-0
XDG_RUNTIME_DIR=/run/user/1000
DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
```

Worker completion notifications use the same restricted SSH route when a remote endpoint is configured. Notification delivery is best-effort and cannot fail worker-result delivery. Clipboard payloads are bounded and image types are validated on both sides.

## Voice dictation

The voice TUI adapter is published as the `@lawaty/lacode/tui` entry point. Enable it in the OpenCode TUI plugin configuration and set options such as:

```json
{
  "plugin": [
    ["@lawaty/lacode", {
      "dictation": true,
      "submit": false,
      "dictateKey": "<leader>v",
      "answerKey": "<leader>a",
      "pauseKey": "alt+p",
      "answers": true,
      "useDaemon": true,
      "maxSeconds": 120,
      "model": "whisper-large-v3-turbo",
      "language": "en",
      "sidebar": { "sections": [{ "id": "context" }, { "id": "pool-slots" }, { "id": "review-steps" }] }
    }]
  ]
}
```

Session notifications cover root-task completion, questions, permission requests, unexpected failures, and delegated-worker handoffs. Child-session idle events, Cartographer maintenance, known quota/rate-limit failures, and aborts are suppressed. Set `sessionExperience.notifications: false` to disable notifications. Notification sounds are enabled by default; set `sessionExperience.sound: false` or `LACODE_SOUND=0` to mute them. Linux desktop permission popups expose Allow once, Always allow, and Reject actions; other desktop environments can still answer through the OpenCode TUI.\n\nThe native sidebar includes Context, MCP, LSP, Todo, Modified files, Review steps, Files under review, and Pool slots sections. Pool slots refresh from the shared capacity state every two seconds and show active/maximum parallel sessions, availability, and cooldown countdowns. The deferred timeline section is not registered. The TUI also provides voice dictation and voice answers for one pending permission/question at a time; use the keyboard when multiple requests are pending. The voice service reads `GROQ_KEY` or `~/.config/lacode/voice.json`. The `lacode-voice` CLI supports `start`, `status`, `doctor`, and Vosk model download commands. The TUI connects to that daemon by default (port 8765) and falls back to direct capture if it is unavailable; set `useDaemon: false` to disable the daemon connection. Vosk and Picovoice wake-word engines are optional dependencies; manual TUI dictation uses the configured microphone capture backend and Groq transcription.

When the project contains `.lacode/context/vocab.md`, dictation supplies its bounded vocabulary terms as transcription guidance. If that curated file is absent, LaCode derives a bounded fallback from supported project manifests. Vocabulary is optional and a vocabulary read failure never discards a transcript. TUI `model` and `language` options apply to direct capture; daemon mode reads those values from `~/.config/lacode/voice.json`.

## Runtime requirements

- Node.js 22.18 or newer.
- OpenCode plugin SDK peer dependency `@opencode-ai/plugin@1.18.34`.


## Slash commands

LaCode registers these OpenCode commands only when the project has not already defined the same name:

- `/pool` — show the live model pool snapshot.
- `/paused` — list active/waiting LaCode workers.
- `/lacode-pause` and `/lacode-resume` — control an existing worker by its task ID while preserving session context.
- `/context-init`, `/context-update`, and `/context-review` — ask Cartographer to initialize, update, or audit project context maps.

The command templates delegate to the same feature-owned tools used by agents; they do not implement separate orchestration paths.


## Provider quota topology

Pool construction can read optional provider quota metadata from `$XDG_CONFIG_HOME/lacode/providers.json` (default: `~/.config/lacode/providers.json`). This file describes how model IDs share upstream quota; it does not set runtime cooldowns or quarantine sibling slots.

Example:

```json
{
  "version": 1,
  "providers": {
    "opencode-go": {
      "quotaScope": "per-model",
      "maxSlots": 3,
      "maxWeight": 4
    },
    "opencode": {
      "quotaScope": "shared",
      "bucket": "opencode-account",
      "maxSlots": 1,
      "maxWeight": 4
    },
    "example-provider": {
      "quotaScope": "grouped",
      "modelBuckets": {
        "example-provider/model-a": "example-account/group-1",
        "example-provider/model-b": "example-account/group-1",
        "example-provider/model-c": "example-account/group-2"
      },
      "maxSlots": 3,
      "weight": 2,
      "maxWeight": 2
    },
    "mistral": {
      "quotaScope": "shared",
      "maxSlots": 1,
      "weight": 1,
      "maxWeight": 2
    }
  }
}
```

OpenCode free is conservatively configured as one shared quota domain, so it contributes one fallback slot by default. If reliable account/provider evidence establishes independent per-model windows, change its `quotaScope` to `per-model` and set `maxSlots`; the builder will then allocate multiple independent free tail slots. Unknown providers are treated as provider-wide shared quota for pool diversity. In grouped mode, models without an explicit mapping also fall back to one provider-wide domain. A shared bucket identifier can be reused across provider aliases when they consume the same upstream quota.

The provider manifest, connected catalogue reader, operational scorer, and scheduled refresh are wired into plugin startup. Automatic generation is used only when no manual pool source is configured.
