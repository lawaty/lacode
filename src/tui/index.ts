/**
 * lacode TUI plugin: sidebar, modes, pause, and remote clipboard diagnostics.
 */
import type { TuiPlugin, TuiPluginApi, TuiPluginModule } from "@opencode-ai/plugin/tui"
import type { PluginOptions } from "@opencode-ai/plugin"
import { watchFile, unwatchFile } from "node:fs"
import { configureReporter, report, reportDebug } from "../lib/reporter.ts"
import { mountSidebar } from "./sidebar.tsx"
import { runPauseSubagent } from "./pause.ts"
import { readModes, toggleMode, type ModeName } from "../lib/modes.ts"
import { isYoloPermission } from "../lib/permission-kinds.ts"
import {
  installClipboardShim,
  shimLogPath,
  readShimLogEntries,
  shimHopMessage,
} from "./clipboard-shim.ts"

export type TuiOptions = {
  pauseKey?: string
}

const DEFAULT_PAUSE_KEY = "alt+p"

type ToastInput = {
  message: string
  title?: string
  variant?: "info" | "success" | "warning" | "error"
  duration?: number
}

type Command = {
  name: string
  title: string
  category: string
  namespace: "palette"
  slashName?: string
  slashAliases?: string[]
  run: (ctx: unknown) => Promise<void>
}

function resolveOptions(options: PluginOptions | undefined): { pauseKey: string | undefined } {
  const o = (options ?? {}) as TuiOptions
  const pauseKey =
    typeof o.pauseKey === "string"
      ? o.pauseKey.length > 0
        ? o.pauseKey
        : undefined
      : DEFAULT_PAUSE_KEY
  return { pauseKey }
}

function toast(api: TuiPluginApi, input: ToastInput): void {
  api.ui.toast(input)
}

function readableError(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string") return err
  if (err && typeof err === "object") {
    const message = (err as { message?: unknown }).message
    if (typeof message === "string" && message.length > 0) return message
    try {
      return JSON.stringify(err)
    } catch {
      return String(err)
    }
  }
  return String(err)
}

function unwrapList(result: unknown): unknown[] {
  if (Array.isArray(result)) return result
  if (result && typeof result === "object") {
    const envelope = result as { data?: unknown; error?: unknown }
    if (envelope.error !== undefined && envelope.error !== null) {
      throw new Error(readableError(envelope.error))
    }
    if (Array.isArray(envelope.data)) return envelope.data
  }
  return []
}

/**
 * Watch the shim diagnostics file and surface fresh failures as toasts.
 * Wrapped so a missing file or a bad entry can never throw into the plugin.
 */
function startShimDiagnosticsWatch(api: TuiPluginApi, logPath: string): void {
  try {
    // A failure from the previous TUI run within 10 minutes still deserves a
    // toast. ISO timestamps are fixed-width UTC, so lexicographic compare is
    // chronological; note `date -u` has 1-second resolution, so two failures
    // within the same second collapse to one.
    const startup = readShimLogEntries(logPath, { maxAgeMs: 10 * 60_000, limit: 1 })
    let lastSeen = startup[0]?.at ?? ""
    if (startup[0]) {
      const mapped = shimHopMessage(startup[0])
      report("clipboard.shim", mapped.message, {
        level: mapped.level,
        detail: { hop: startup[0].hop, code: startup[0].code, log: logPath },
      })
    }

    const onChange = (): void => {
      try {
        const entries = readShimLogEntries(logPath, { maxAgeMs: 60_000, limit: 5 })
        const fresh = entries.filter((entry) => entry.at > lastSeen)
        if (fresh.length === 0) return
        const newest = fresh[fresh.length - 1]
        lastSeen = newest.at
        const mapped = shimHopMessage(newest)
        // One toast per burst; the reporter's 60s dedupe + 10-min toast
        // cooldown bound repeats.
        report("clipboard.shim", mapped.message, {
          level: mapped.level,
          detail: { hop: newest.hop, code: newest.code, log: logPath },
        })
      } catch {
        // The file may have vanished mid-read; nothing to surface.
      }
    }
    watchFile(logPath, { interval: 2000 }, onChange)
    api.lifecycle.onDispose(() => unwatchFile(logPath, onChange))
  } catch {
    // Diagnostics are best-effort; they must never break plugin load.
  }
}

const tui: TuiPlugin = async (api, options) => {
  // Attach the TUI sinks to the global reporter. Merge-only: the server
  // plugin's sinks from src/index.ts are preserved when both load.
  configureReporter({
    appLog: (body) => api.client?.app?.log?.({ body }),
    showToast: (body) => {
      api.ui.toast({
        title: body.title,
        message: body.message,
        variant: body.variant,
        duration: body.duration,
      })
    },
  })

  // Install the remote clipboard shim before any await: opencode's native
  // Ctrl+V paste spawns wl-paste/xclip with PATH at spawn time, so the
  // wrappers must be on PATH before the TUI starts handling input. The shim is
  // synchronous and never throws, so it cannot prevent plugin load.
  const shim = installClipboardShim()
  if (shim.installed) {
    startShimDiagnosticsWatch(api, shimLogPath())
  } else if (shim.reason === "no-tunnel") {
    report("clipboard.shim", "remote image paste unavailable: no tunnel config (OC_LOCAL_USER) — see docs/TUNNEL.md", {
      level: "warn",
      detail: { reason: "no-tunnel" },
    })
  } else if (shim.reason === "error") {
    report("clipboard.shim", `clipboard shim install failed: ${shim.detail ?? "unknown error"}`, {
      level: "error",
      detail: { reason: "error" },
    })
  } else {
    reportDebug("clipboard.shim", `clipboard shim not installed (${shim.reason ?? "unknown"})`)
  }

  // LaCode sidebar is separate from voice. Mount it before option handling so
  // setup issues never cost the sidebar.
  try {
    await mountSidebar(api, options)
  } catch (error) {
    // A broken sidebar must never cost other TUI features, but it must not be silent.
    void api.client?.app?.log?.({
      body: { service: "sidebar", level: "warn", message: `LaCode sidebar registration failed: ${String(error)}` },
    })?.catch?.(() => {})
    report("tui.sidebar", "LaCode sidebar registration failed", { level: "warn", error })
  }

  const opts = resolveOptions(options)

  async function drainPendingMode(): Promise<void> {
    try {
      const [questions, permissions] = await Promise.all([
        api.client.question.list(),
        api.client.permission.list(),
      ])
      void questions
      for (const request of unwrapList(permissions) as Array<{ id: string; permission: string }>) {
        if (isYoloPermission(request.permission)) {
          await api.client.permission.reply({ requestID: request.id, reply: "once" })
        }
      }
    } catch {
      // Best effort: the server plugin re-checks the mode before the next prompt.
    }
  }

  async function runToggleMode(name: ModeName): Promise<void> {
    try {
      const next = toggleMode(name)
      toast(api, {
        variant: next[name] ? "success" : "info",
        message: `${name.toUpperCase()} mode ${next[name] ? "on" : "off"}`,
      })
      if (next[name]) await drainPendingMode()
    } catch (error) {
      toast(api, { variant: "error", message: `Could not toggle ${name.toUpperCase()}: ${String(error)}` })
    }
  }

  async function runModeStatus(): Promise<void> {
    try {
      const modes = readModes()
      toast(api, {
        variant: "info",
        message: `YOLO ${modes.yolo ? "on" : "off"}`,
      })
    } catch (error) {
      toast(api, { variant: "error", message: `Could not read mode state: ${String(error)}` })
    }
  }

  const commands: Command[] = [
    { name: "lacode.mode.yolo", title: "Mode: toggle YOLO (auto-approve file/directory access)", category: "Modes", namespace: "palette", slashName: "yolo", run: async () => runToggleMode("yolo") },
    { name: "lacode.mode.status", title: "Mode: show YOLO status", category: "Modes", namespace: "palette", slashName: "modes", run: async () => runModeStatus() },
  ]

  api.keymap.registerLayer({ mode: "base", commands, bindings: [] } as any)

  // Pause is a session-wide shortcut and must fire even when the view has no
  // prompt input (viewing a sub-agent session). Register it in an unmoded layer
  // so it is active in every TUI mode, not only the base prompt layer.
  const pauseCommand: Command = {
    name: "lacode.pause.subagent",
    title: "Pause: abort running sub-agent",
    category: "Pause",
    namespace: "palette",
    run: async () => runPauseSubagent(api, opts.pauseKey),
  }
  const pauseBindings: Array<{ key: string; cmd: string; desc: string }> = opts.pauseKey
    ? [{ key: opts.pauseKey, cmd: pauseCommand.name, desc: "Pause: abort running sub-agent" }]
    : []
  api.keymap.registerLayer({ commands: [pauseCommand], bindings: pauseBindings } as any)
}

const mod: TuiPluginModule = {
  id: "lacode.tui",
  tui,
}

export default mod
