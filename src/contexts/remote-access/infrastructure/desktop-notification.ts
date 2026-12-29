import { spawn } from "node:child_process"
import type { RemoteNotification } from "../domain/remote-notification.ts"

export function deliverDesktopNotification(notification: RemoteNotification, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const args: [string, string[]] | undefined = platform === "darwin"
    ? ["osascript", ["-e", "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run", notification.title, notification.message]]
    : platform === "win32"
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
          "Add-Type -AssemblyName System.Windows.Forms; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.BalloonTipTitle=$args[0]; $n.BalloonTipText=$args[1]; $n.Visible=$true; $n.ShowBalloonTip(5000); Start-Sleep -Seconds 6; $n.Dispose()",
          notification.title, notification.message]]
      : ["notify-send", ["--urgency=" + notification.urgency, notification.title, notification.message]]
  return new Promise(resolve => {
    const child = spawn(args[0], args[1], { stdio: "ignore", windowsHide: true })
    const timer = setTimeout(() => child.kill("SIGKILL"), 7000)
    child.once("error", () => { clearTimeout(timer); resolve(false) })
    child.once("close", code => { clearTimeout(timer); resolve(code === 0) })
  })
}
