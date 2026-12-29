#!/usr/bin/env node
import { homedir } from "node:os"
import { join } from "node:path"
import { readFile } from "node:fs/promises"
import { parseRemoteEnvironment } from "../remote-environment.ts"
import { serveRemoteClipboardRequest } from "../../application/serve-remote-clipboard.ts"
import { decodeRemoteNotificationCommand } from "../../domain/remote-notification.ts"
import { SystemClipboardImageReader } from "../../../clipboard/infrastructure/system-clipboard-image-reader.ts"
import { deliverDesktopNotification } from "../desktop-notification.ts"

async function loadDesktopEnvironment(): Promise<Record<string, string>> {
  const path = join(process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), ".config"), "opencode", "receive.env")
  try {
    return parseRemoteEnvironment(await readFile(path, "utf8"))
  } catch {
    return {}
  }
}

async function main() {
  const command = process.env.SSH_ORIGINAL_COMMAND ?? ""
  const settings = await loadDesktopEnvironment()
  for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY"] as const) {
    const value = settings[key]
    if (value && !/[\r\n\u0000]/.test(value)) process.env[key] = value
  }

  if (command === "clipboard-image") {
    const response = await serveRemoteClipboardRequest({
      reader: new SystemClipboardImageReader(),
      settings,
    })
    process.stdout.write(JSON.stringify(response) + "\n")
    return
  }

  const notification = decodeRemoteNotificationCommand(command)
  if (notification) {
    const delivery = await deliverDesktopNotification(notification)
    if (delivery.action) process.stdout.write(delivery.action + "\n")
    if (!delivery.delivered) process.exitCode = 1
    return
  }

  process.stderr.write("unsupported remote command\n")
  process.exitCode = 2
}

void main().catch(() => {
  if (process.env.SSH_ORIGINAL_COMMAND === "clipboard-image") {
    process.stdout.write(JSON.stringify({ ok: false, error: "no-image" }) + "\n")
  } else {
    process.exitCode = 1
  }
})
