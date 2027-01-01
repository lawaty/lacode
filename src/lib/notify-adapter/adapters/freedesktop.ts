// notify-send (freedesktop) desktop adapter.
//
// This is the Linux notify-send implementation extracted out of
// src/tunnel/index.ts. It is a move/extraction: the behavior is byte-for-byte
// identical to the previous notify-send branch of sendLocal. sendLocal now
// dispatches through selectAdapter.
//
// This module is pure: it imports nothing from src/tunnel or src/plugins.

import { closeSync, mkdirSync, openSync } from "node:fs"
import { reportDebug, reportError } from "../../reporter.ts"
import { notificationIdFile, notificationStateDir } from "../../notify.ts"
import { exec, have } from "../exec.ts"
import { closeCorrelationKey, recordNotificationId } from "../ids.ts"
import { sessionBusEnv, supportsNotifyAction, supportsNotifyIdFd } from "../probe.ts"
import {
  normalizeIcon,
  normalizeUrgency,
  presentCorrelationKey,
  safeMessage,
  safeRequestId,
  safeTitle,
} from "../text.ts"
import type {
  AdapterContext,
  AdapterResult,
  CloseTarget,
  DesktopAdapter,
  ExecSeam,
  NotifyRequest,
} from "../types.ts"

/**
 * The freedesktop "never expire" timeout. A notification is not dismissed by a
 * timer: it stays on the desktop until the user closes it.
 */
export const NEVER_EXPIRE_FLAG = "--expire-time=0"

/**
 * The app name the popup is raised under.
 */
export const APP_NAME_FLAG = "--app-name=LaCode"

/**
 * The buttons an actionable notification offers.
 */
export const NOTIFICATION_ACTIONS: ReadonlyArray<readonly [string, string]> = [
  ["once", "Allow once"],
  ["always", "Always allow"],
  ["reject", "Deny"],
]

/**
 * How long an actionable notification waits for the user.
 */
export const ACTION_WAIT_MS = 10 * 60_000

/**
 * Split what notify-send printed into the notification id and the action.
 */
export const splitNotifyOutput = (stdout: string): { id: string; action: string } => {
  const newline = stdout.indexOf("\n")
  if (newline === -1) return { id: stdout.trim(), action: "" }
  return { id: stdout.slice(0, newline).trim(), action: stdout.slice(newline + 1).trim() }
}

const DAEMON_PROBES: ReadonlyArray<{ tool: string; args: string[] }> = [
  {
    tool: "gdbus",
    args: [
      "call",
      "--session",
      "--dest",
      "org.freedesktop.Notifications",
      "--object-path",
      "/org/freedesktop/Notifications",
      "--method",
      "org.freedesktop.Notifications.GetCapabilities",
    ],
  },
  {
    tool: "dbus-send",
    args: [
      "--session",
      "--print-reply",
      "--dest=org.freedesktop.Notifications",
      "/org/freedesktop/Notifications",
      "org.freedesktop.Notifications.GetCapabilities",
    ],
  },
  {
    tool: "busctl",
    args: [
      "--user",
      "call",
      "org.freedesktop.Notifications",
      "/org/freedesktop/Notifications",
      "org.freedesktop.Notifications",
      "GetCapabilities",
    ],
  },
]

/**
 * Check whether the freedesktop notification daemon is reachable on the session
 * bus. Returns null when reachable or when reachability cannot be verified (no
 * probe tool on PATH). Returns a failure detail when a probe tool is available
 * but the daemon is not reachable.
 */
const daemonProbeFailure = (
  execFn: ExecSeam,
  platform: NodeJS.Platform,
  busEnv: NodeJS.ProcessEnv,
): string | null => {
  for (const probe of DAEMON_PROBES) {
    if (!have(probe.tool, execFn, platform)) continue
    const result = execFn(probe.tool, probe.args, {
      timeout: 2000,
      ...(Object.keys(busEnv).length > 0 ? { env: busEnv } : {}),
    })
    if (result.ok) return null
    return result.stderr || result.detail || "notification daemon org.freedesktop.Notifications is not reachable on the session bus"
  }
  return null
}

export const freedesktopAdapter: DesktopAdapter = {
  id: "notify-send",
  capabilities() {
    return {
      actions: true,
      inlineReply: false,
      closeByKey: true,
      closeById: false,
      persistence: true,
      grouping: false,
      dndAware: false,
      activation: false,
      integratedSound: false,
    }
  },
  probe(ctx: AdapterContext) {
    return { available: have("notify-send", ctx.exec, ctx.platform) }
  },
  close(target: CloseTarget, _ctx: AdapterContext): boolean {
    return target.kind === "key" ? closeCorrelationKey(target.key) : false
  },
  notify(request: NotifyRequest, ctx: AdapterContext): AdapterResult {
    try {
      const execFn = ctx.exec ?? exec
      const platform = ctx.platform ?? process.platform
      const busEnv = sessionBusEnv()
      const probeFailure = daemonProbeFailure(execFn, platform, busEnv)
      if (probeFailure) {
        return { ok: false, detail: probeFailure, channel: "notify-send" }
      }
      const title = safeTitle(request.title)
      const body = safeMessage(request.message)
      const requestID = safeRequestId(request.requestID)
      const actionable = requestID !== undefined
      const canAction = actionable && supportsNotifyAction(execFn)
      const actionArgs = canAction
        ? NOTIFICATION_ACTIONS.map(([name, label]) => `--action=${name}=${label}`)
        : []
      const correlationKey = presentCorrelationKey(request.correlationKey)
      const trackable = correlationKey !== undefined

      let idFd: number | undefined
      let useIdFd = false
      if (trackable && correlationKey !== undefined && supportsNotifyIdFd(execFn)) {
        try {
          mkdirSync(notificationStateDir(), { recursive: true })
          idFd = openSync(notificationIdFile(correlationKey), "a")
          useIdFd = true
        } catch (error) {
          reportDebug("notify-adapter.freedesktop-idfd", "could not open the notification id fd; falling back to --print-id", { error })
          idFd = undefined
          useIdFd = false
        }
      }

      const args = [
        title,
        body,
        APP_NAME_FLAG,
        "--urgency=" + normalizeUrgency(request.urgency),
        "--icon=" + normalizeIcon(request.icon),
        NEVER_EXPIRE_FLAG,
        ...(trackable ? [useIdFd ? "--id-fd=3" : "--print-id"] : []),
        ...actionArgs,
      ]

      const timeout = canAction ? ACTION_WAIT_MS : 5000

      try {
        const result = execFn("notify-send", args, {
          timeout,
          extraFd: idFd,
          ...(Object.keys(busEnv).length > 0 ? { env: busEnv } : {}),
        })
        const printed =
          trackable && !useIdFd
            ? splitNotifyOutput(result.stdout)
            : { id: "", action: result.stdout.trim() }
        const action = canAction ? printed.action : ""
        if (!useIdFd && correlationKey !== undefined && printed.id) {
          recordNotificationId(correlationKey, printed.id)
        }
        return {
          ok: result.ok,
          detail: result.ok ? undefined : result.stderr || result.detail,
          channel: "notify-send",
          ...(action ? { action } : {}),
        }
      } finally {
        if (idFd !== undefined) {
          try {
            closeSync(idFd)
          } catch (error) {
            // A close failure after notify-send has exited is not actionable.
            reportDebug("notify-adapter.freedesktop-close", "could not close the notification id fd after delivery", { error })
          }
        }
      }
    } catch (error) {
      reportError("notify-adapter.freedesktop", error, { detail: { channel: "notify-send" } })
      return { ok: false, detail: String(error), channel: "notify-send" }
    }
  },
}
