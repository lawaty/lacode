import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { installClipboardShim, readShimLogEntries, shimHopMessage, shimLogPath } from "./clipboard-shim.ts"

export function installClipboardTui(api: TuiPluginApi): void {
  const shim = installClipboardShim()
  if (shim.installed) {
    const logPath = shimLogPath()
    const seen = new Set(readShimLogEntries(logPath, { limit: 20 }).map(entry => entry.at + entry.hop + entry.code + entry.detail))
    const timer = setInterval(() => {
      for (const entry of readShimLogEntries(logPath, { maxAgeMs: 10 * 60_000, limit: 20 })) {
        const key = entry.at + entry.hop + entry.code + entry.detail
        if (seen.has(key)) continue
        seen.add(key)
        if (seen.size > 256) seen.delete(seen.values().next().value!)
        const message = shimHopMessage(entry)
        api.ui.toast({
          title: "LaCode clipboard",
          message: message.message,
          variant: message.level === "error" ? "error" : "warning",
        })
      }
    }, 2000)
    timer.unref?.()
    api.lifecycle.onDispose(() => clearInterval(timer))
  } else if (shim.reason === "no-tunnel") {
    api.ui.toast({ title: "LaCode clipboard", message: "Remote clipboard is unavailable: configure the SSH tunnel.", variant: "warning" })
  }
}
