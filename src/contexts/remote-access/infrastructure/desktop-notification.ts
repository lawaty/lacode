import { spawn } from "node:child_process"

type Urgency = "low" | "normal" | "critical"
export type DesktopNotificationRequest = {
  title: string
  message: string
  urgency: Urgency
  requestIDs?: string[]
  sound?: "done" | "question" | "permission" | "error" | "none"
}

type CommandResult = { ok: boolean; stdout: string; timedOut: boolean }

function run(command: string, args: string[], timeoutMs = 2_000): Promise<CommandResult> {
  return new Promise(resolve => {
    let settled = false
    let stdout = ""
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
    const finish = (result: CommandResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish({ ok: false, stdout, timedOut: true })
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on("data", chunk => {
      if (stdout.length < 200) stdout += String(chunk)
    })
    child.on("error", () => finish({ ok: false, stdout, timedOut: false }))
    child.on("exit", code => finish({ ok: code === 0, stdout, timedOut: false }))
  })
}

async function playSound(sound: DesktopNotificationRequest["sound"]): Promise<void> {
  if (!sound || sound === "none") return
  if (process.platform === "linux") {
    const id = ({ done: "complete", question: "dialog-question", permission: "dialog-warning", error: "dialog-error" } as const)[sound]
    const result = await run("canberra-gtk-play", ["--id=" + id], 1500)
    if (!result.ok) {
      await run("paplay", ["/usr/share/sounds/freedesktop/stereo/" + id + ".oga"], 1500)
    }
    return
  }
  if (process.platform === "darwin") {
    const file = ({ done: "Glass", question: "Ping", permission: "Funk", error: "Basso" } as const)[sound]
    await run("afplay", ["/System/Library/Sounds/" + file + ".aiff"], 2000)
    return
  }
  if (process.platform === "win32") {
    const method = ({ done: "Asterisk", question: "Question", permission: "Exclamation", error: "Hand" } as const)[sound]
    const script = "[System.Media.SystemSounds]::" + method + ".Play()"
    await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 2000)
  }
}

export async function deliverDesktopNotification(request: DesktopNotificationRequest): Promise<{ delivered: boolean; action?: string }> {
  const title = request.title.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 160)
  const message = request.message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 1200)
  const urgency = request.urgency
  const actionable = Boolean(request.requestIDs?.length)
  await playSound(request.sound)

  if (process.platform === "linux") {
    const base = ["--app-name=LaCode", "--urgency=" + urgency, "--expire-time=0", "--", title, message]
    if (actionable) {
      const result = await run("notify-send", [
        "--app-name=LaCode", "--urgency=" + urgency, "--expire-time=0",
        "--action=once=Allow once", "--action=always=Always allow", "--action=reject=Reject",
        "--wait", "--", title, message,
      ], 10 * 60_000 + 30_000)
      if (result.ok || result.timedOut) {
        const action = result.stdout.trim()
        return { delivered: true, ...(action ? { action } : {}) }
      }
    }
    const result = await run("notify-send", base)
    return { delivered: result.ok }
  }

  if (process.platform === "darwin") {
    const script = 'display notification (item 1 of argv) with title (item 2 of argv)'
    const result = await run("osascript", ["-e", script, message, title])
    return { delivered: result.ok }
  }

  if (process.platform === "win32") {
    const script = [
      '$title = $args[0]; $message = $args[1]',
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
      '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
      '$xml.LoadXml("<toast><visual><binding template=\"ToastGeneric\"><text>$([System.Security.SecurityElement]::Escape($title))</text><text>$([System.Security.SecurityElement]::Escape($message))</text></binding></visual></toast>")',
      '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
      '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("LaCode").Show($toast)',
    ].join("; ")
    const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script, title, message])
    return { delivered: result.ok }
  }

  return { delivered: false }
}
