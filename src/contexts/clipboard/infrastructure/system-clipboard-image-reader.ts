import { execFile } from "node:child_process"
import type { ClipboardImageReader } from "../application/ports.ts"

type RunResult = { ok: boolean; stdout: Buffer }
type Run = (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<RunResult>

const defaultRun: Run = (command, args, env) => new Promise(resolve => {
  execFile(command, args, {
    env,
    encoding: "buffer",
    timeout: 3_000,
    maxBuffer: 4 * 1024 * 1024 + 1,
    windowsHide: true,
  }, (error, stdout) => {
    resolve({ ok: !error && Buffer.isBuffer(stdout) && stdout.length > 0, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0) })
  })
})

/** Reads only image data; text clipboard contents are never returned as an image. */
export class SystemClipboardImageReader implements ClipboardImageReader {
  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly run: Run = defaultRun,
  ) {}

  async readImage(): Promise<Buffer | null> {
    const candidates: Array<[string, string[]]> = this.platform === "darwin"
      ? [["pngpaste", ["-"]]]
      : this.platform === "win32"
        ? [["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
            "Add-Type -AssemblyName System.Windows.Forms; $i=[Windows.Forms.Clipboard]::GetImage(); if ($null -eq $i) { exit 2 }; $m=New-Object IO.MemoryStream; $i.Save($m,[Drawing.Imaging.ImageFormat]::Png); [Console]::OpenStandardOutput().Write($m.ToArray(),0,$m.Length)"]]]
        : [
            ["wl-paste", ["--no-newline", "--type", "image/png"]],
            ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]],
          ]
    for (const [command, args] of candidates) {
      try {
        const result = await this.run(command, args, this.env)
        if (result.ok && result.stdout.length > 0) return result.stdout
      } catch {
        // A missing desktop utility or empty clipboard advances to the next adapter.
      }
    }
    return null
  }
}
