/**
 * Clipboard image reading.
 *
 * Reads an image from the system clipboard through the platform's native
 * tooling: wl-paste/xclip on Linux, pngpaste on macOS, PowerShell on
 * Windows. Pure helper module: exports no plugin, never writes to stdout,
 * never throws; every failure path resolves to `null`.
 *
 * Failures are reported through the global reporter (src/lib/reporter.ts)
 * with distinct events: debug level for normal absences (tool not installed,
 * empty clipboard), warn for real faults (tool failed, non-image data), and
 * error for crashes. Reporting is inert until an entry point configures its
 * sinks, so a bare lib context stays silent.
 */

import { spawnSync } from "node:child_process"
import { readdirSync, statSync } from "node:fs"
import { readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { report, reportDebug, reportError } from "./reporter.ts"

export type ClipboardRun = (
  cmd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
) => Promise<{ ok: boolean; stdout: Buffer; stderr: string }>

export type ClipboardDeps = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  run?: ClipboardRun
  have?: (cmd: string, env?: NodeJS.ProcessEnv) => boolean
}

export type ResolveClipboardEnvOptions = {
  /** Override the uid used to locate /run/user/<uid>. Defaults to process.getuid(). */
  uid?: number
  /** Override the parent of the runtime dir. Defaults to "/run/user". */
  runtimeRoot?: string
  /** Override the X11 socket dir. Defaults to "/tmp/.X11-unix". */
  x11Dir?: string
  /** Override the platform check. Defaults to process.platform. */
  platform?: NodeJS.Platform
}

const isFilled = (value: string | undefined): boolean => typeof value === "string" && value.length > 0

/** Never throws: an unreadable path is simply not a directory or a socket. */
const statKind = (path: string): "dir" | "socket" | "other" => {
  try {
    const stat = statSync(path)
    if (stat.isSocket()) return "socket"
    if (stat.isDirectory()) return "dir"
    return "other"
  } catch {
    return "other"
  }
}

/** Never throws: an unreadable directory yields no entries. */
const sortedEntries = (dir: string): string[] => {
  try {
    return readdirSync(dir).sort()
  } catch {
    return []
  }
}

/**
 * Fill the Linux GUI variables that a forced command / sshd session leaves
 * unset, without overwriting anything the caller already provided.
 *
 * A reverse-tunnel receiver runs with a bare environment: no XDG_RUNTIME_DIR,
 * no WAYLAND_DISPLAY, no DISPLAY. wl-paste and xclip need those to find the
 * compositor / X socket, so derive them from the well-known locations:
 *
 * - XDG_RUNTIME_DIR from /run/user/<uid> when that directory exists.
 * - WAYLAND_DISPLAY from the first `wayland-*` socket in that runtime dir
 *   (ignoring `*.lock` files and anything that is not a socket).
 * - DISPLAY from the first /tmp/.X11-unix/X<N> socket.
 * - PATH gains $HOME/.local/bin when HOME is set and that exact segment is not
 *   already present. sshd's forced-command PATH omits ~/.local/bin, where
 *   wl-paste often lives, so the tool probe and spawn would otherwise report
 *   "no image" even with the GUI variables derived above.
 *
 * Returns `env` unchanged on non-Linux, and a copy with only the missing
 * variables filled on Linux. Never throws: every filesystem probe is guarded,
 * so a permission error or a missing directory just leaves that variable unset.
 * The options exist so unit tests can point at temp dirs instead of the real
 * system; production callers pass none.
 */
export function resolveClipboardEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveClipboardEnvOptions = {},
): NodeJS.ProcessEnv {
  try {
    const platform = options.platform ?? process.platform
    if (platform !== "linux") return env

    const result: NodeJS.ProcessEnv = { ...env }

    if (!isFilled(result.XDG_RUNTIME_DIR)) {
      const uid = options.uid ?? process.getuid?.()
      if (typeof uid === "number" && Number.isFinite(uid)) {
        const root = options.runtimeRoot ?? "/run/user"
        const candidate = join(root, String(uid))
        if (statKind(candidate) === "dir") result.XDG_RUNTIME_DIR = candidate
      }
    }

    if (!isFilled(result.WAYLAND_DISPLAY) && isFilled(result.XDG_RUNTIME_DIR)) {
      const dir = result.XDG_RUNTIME_DIR as string
      for (const name of sortedEntries(dir)) {
        if (!name.startsWith("wayland-") || name.endsWith(".lock")) continue
        if (statKind(join(dir, name)) !== "socket") continue
        result.WAYLAND_DISPLAY = name
        break
      }
    }

    if (!isFilled(result.DISPLAY)) {
      const dir = options.x11Dir ?? "/tmp/.X11-unix"
      for (const name of sortedEntries(dir)) {
        if (!/^X\d+$/.test(name)) continue
        if (statKind(join(dir, name)) !== "socket") continue
        result.DISPLAY = `:${name.slice(1)}`
        break
      }
    }

    // sshd's forced-command PATH omits ~/.local/bin, where wl-paste often
    // lives. Prepend it so both the `have` probe and the child spawn can find
    // the tool. The check is on exact colon-delimited segments, not a substring,
    // so a PATH that already carries the directory is left completely alone.
    const home = result.HOME
    if (isFilled(home)) {
      const localBin = join(home as string, ".local", "bin")
      const pathValue = result.PATH
      const segments = isFilled(pathValue) ? (pathValue as string).split(":") : []
      if (!segments.includes(localBin)) {
        const defaults = ["/usr/local/bin", "/usr/bin", "/bin"]
        result.PATH = segments.length > 0
          ? [localBin, ...segments].join(":")
          : [localBin, ...defaults].join(":")
      }
    }

    return result
  } catch {
    return env
  }
}

/** Real runs get this long before the child is killed. */
const RUN_TIMEOUT_MS = 3000

/**
 * Default runner, mirroring the spawn style of src/tunnel/index.ts: a
 * synchronous spawn in a never-throwing envelope. Differences the clipboard
 * contract forces: stdout stays a Buffer, the timeout kills with SIGKILL
 * (tunnel relies on the spawnSync default), and spawn errors (ENOENT,
 * ETIMEDOUT, ...) fold their reason into stderr instead of a detail field.
 */
const defaultRun: ClipboardRun = async (cmd, args, env) => {
  try {
    const result = spawnSync(cmd, args, {
      timeout: RUN_TIMEOUT_MS,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
      env,
    })
    const stderr = result.stderr ? result.stderr.toString().trim() : ""
    const detail = result.error
      ? String((result.error as NodeJS.ErrnoException).code ?? result.error.message)
      : ""
    return {
      ok: result.status === 0,
      stdout: result.stdout ?? Buffer.alloc(0),
      stderr: [stderr, detail].filter(Boolean).join("\n"),
    }
  } catch (error) {
    return { ok: false, stdout: Buffer.alloc(0), stderr: String(error) }
  }
}

/** Mirrors have() in src/tunnel/index.ts: sh -c "command -v <cmd>". */
const defaultHave = (cmd: string, env?: NodeJS.ProcessEnv): boolean => {
  try {
    return spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8", env }).status === 0
  } catch {
    return false
  }
}

/** Accept only bytes carrying a known image signature (PNG/JPEG/GIF/WebP). */
const hasImageSignature = (bytes: Buffer): boolean => {
  const head = bytes.toString("latin1", 0, 12)
  if (head.startsWith("\x89PNG")) return true
  if (head.startsWith("\xff\xd8\xff")) return true
  if (head.startsWith("GIF8")) return true
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return true
  return false
}

/** Fold a tool's stderr into a short suffix for a failure message. */
const detailSuffix = (stderr: string): string => (stderr ? `: ${stderr}` : "")

/** Linux tool order: Wayland sessions try wl-paste first, X11 tries xclip first. */
const linuxCandidates = (env: NodeJS.ProcessEnv): Array<{ cmd: string; args: string[] }> => {
  const xclip = { cmd: "xclip", args: ["-selection", "clipboard", "-t", "image/png", "-o"] }
  const wlPaste = { cmd: "wl-paste", args: ["--type", "image/png"] }
  const wayland = Boolean(env.WAYLAND_DISPLAY) || env.XDG_SESSION_TYPE === "wayland"
  return wayland ? [wlPaste, xclip] : [xclip, wlPaste]
}

/**
 * PowerShell: save the clipboard image to a temp PNG and print its path.
 * exit 1 when the clipboard holds no image, so ok comes back false.
 */
const WINDOWS_SCRIPT = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "Add-Type -AssemblyName System.Drawing",
  "$img = [System.Windows.Forms.Clipboard]::GetImage()",
  "if ($null -eq $img) { exit 1 }",
  "$path = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), [System.IO.Path]::GetRandomFileName()) + '.png'",
  "$img.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)",
  "Write-Output $path",
].join("\n")

/** Windows: PowerShell writes the image to a temp PNG and prints the path. */
const readWindows = async (run: ClipboardRun): Promise<Buffer | null> => {
  const result = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT])
  if (!result.ok) {
    report("clipboard.reader", `powershell clipboard read failed${detailSuffix(result.stderr)}`, {
      level: "warn",
      detail: { tool: "powershell" },
    })
    return null
  }
  const path = result.stdout.toString("utf8").replace(/^\uFEFF/, "").trim()
  if (!path) {
    reportDebug("clipboard.reader", "clipboard is empty (powershell)")
    return null
  }
  try {
    const bytes = await readFile(path)
    if (!hasImageSignature(bytes)) {
      report("clipboard.reader", "powershell returned data without a recognized image signature", {
        level: "warn",
        detail: { tool: "powershell" },
      })
      return null
    }
    return bytes
  } finally {
    await rm(path, { force: true }).catch(() => {})
  }
}

/**
 * Read an image from the system clipboard. Returns the raw image bytes
 * (PNG, JPEG, GIF or WebP signature required), untouched, or null when the
 * clipboard holds no image, a needed binary is missing, or anything fails
 * along the way. Never writes to stdout, never throws; failures are reported
 * through the global reporter at a level matching their severity.
 */
export async function readClipboardImage(deps: ClipboardDeps = {}): Promise<Buffer | null> {
  try {
    const platform = deps.platform ?? process.platform
    const env = deps.env ?? process.env
    const run = deps.run ?? defaultRun
    const have = deps.have ?? defaultHave

    if (platform === "darwin") {
      if (!have("pngpaste")) {
        reportDebug("clipboard.reader", "pngpaste not installed — macOS clipboard images need it", {
          detail: { platform: "darwin" },
        })
        return null
      }
      const result = await run("pngpaste", ["-"])
      if (!result.ok) {
        report("clipboard.reader", `pngpaste failed${detailSuffix(result.stderr)}`, {
          level: "warn",
          detail: { tool: "pngpaste" },
        })
        return null
      }
      if (result.stdout.length === 0) {
        reportDebug("clipboard.reader", "clipboard is empty (pngpaste)")
        return null
      }
      if (!hasImageSignature(result.stdout)) {
        report("clipboard.reader", "pngpaste returned data without a recognized image signature", {
          level: "warn",
          detail: { tool: "pngpaste" },
        })
        return null
      }
      return result.stdout
    }

    if (platform === "win32") {
      return await readWindows(run)
    }

    if (platform === "linux") {
      // A forced command / sshd session has no GUI env at all. Derive the
      // missing variables from the well-known socket locations and hand the
      // result to the child, without overwriting anything already set. Tool
      // ordering stays keyed off the caller's env so injected seams keep their
      // existing behavior; only the environment the child sees is enriched.
      const childEnv = resolveClipboardEnv(env)
      const candidates = linuxCandidates(childEnv)
      const missing: string[] = []
      for (const candidate of candidates) {
        if (!have(candidate.cmd, childEnv)) {
          missing.push(candidate.cmd)
          continue
        }
        const result = await run(candidate.cmd, candidate.args, childEnv)
        if (!result.ok) {
          report("clipboard.reader", `${candidate.cmd} failed${detailSuffix(result.stderr)}`, {
            level: "warn",
            detail: { tool: candidate.cmd },
          })
          continue
        }
        if (result.stdout.length === 0) {
          reportDebug("clipboard.reader", `clipboard is empty (${candidate.cmd})`)
          continue
        }
        if (!hasImageSignature(result.stdout)) {
          report("clipboard.reader", `${candidate.cmd} returned data without a recognized image signature`, {
            level: "warn",
            detail: { tool: candidate.cmd },
          })
          continue
        }
        return result.stdout
      }
      if (missing.length === candidates.length) {
        reportDebug("clipboard.reader", `no clipboard tool found (tried: ${missing.join(", ")})`, {
          detail: { platform: "linux" },
        })
      }
      return null
    }

    return null
  } catch (error) {
    reportError("clipboard.reader", error)
    return null
  }
}
