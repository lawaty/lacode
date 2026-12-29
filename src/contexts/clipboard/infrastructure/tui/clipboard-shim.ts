/**
 * Remote clipboard shim for opencode's native Ctrl+V image paste.
 *
 * opencode's Linux paste path spawns `wl-paste -t image/png`, then
 * `xclip -selection clipboard -t image/png -o`, using `process.env.PATH` at
 * spawn time. On a remote host neither tool can see the desktop clipboard, so
 * the native paste silently produces nothing and the user falls back to a
 * slash command. This module installs tiny wrapper scripts ahead of the real
 * binaries on PATH: for an image request they ask the desktop for the image
 * over the existing SSH notification tunnel (the same `clipboard-image` verb
 * the slash-command bridge uses), and for everything else they delegate to
 * the real tool unchanged.
 *
 * The wrappers are POSIX sh, carry every config value as a single-quoted
 * literal, and never throw into the TUI: a broken shim costs one paste path,
 * never the plugin. Local sessions are untouched -- nothing is written and
 * PATH is not changed unless this process is remote and a tunnel is configured.
 *
 * Failures are best-effort diagnostics, not silence: each wrapper appends one
 * tab-separated line (UTC timestamp, hop, code, detail) to a diagnostics file
 * at `$XDG_DATA_HOME/opencode/lacode/clipboard-shim.log` (or
 * `$HOME/.local/share/opencode/lacode/clipboard-shim.log`). The log is capped
 * at 256 KiB. It never touches stdout -- stdout is reserved for image bytes --
 * and never changes the exit status: every failure path still exits 0. The TUI
 * watches that file and surfaces fresh entries as toasts.
 */

import { mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { isRemoteExecution, resolveRemoteEndpoint, type RemoteEndpoint } from "../../../remote-access/domain/remote-endpoint.ts"
import { loadRemoteEnvironmentSync } from "../../../remote-access/infrastructure/remote-environment.ts"

const CLIPBOARD_REQUEST_VERB = "clipboard-image"
const reportDebug = (..._args: unknown[]) => {}
const markerFor = (env: NodeJS.ProcessEnv) => loadRemoteEnvironmentSync({ home: env.HOME, configHome: env.XDG_CONFIG_HOME })
const realIsRemote = (env: NodeJS.ProcessEnv) => isRemoteExecution(env, markerFor(env))
const realResolveTunnel = (env: NodeJS.ProcessEnv): RemoteEndpoint => resolveRemoteEndpoint(env, markerFor(env)) ?? {
  user: "", host: "", port: 10022, identityFile: "", connectTimeoutMs: 5000,
}

/** Env knob matching the image-paste options: `0`/`false` turns the shim off. */
export const DISABLE_ENV = "LACODE_IMAGE_REMOTE_CLIPBOARD"

/** Directory, relative to the data home, that holds the generated wrappers. */
export const SHIM_REL_DIR = join("opencode", "lacode", "clipboard-bin")

/** Where the generated wrappers write their best-effort diagnostics (same data home as the wrappers). */
export function shimLogPath(env: NodeJS.ProcessEnv = process.env): string {
  const dataHome = env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share")
  return join(dataHome, "opencode", "lacode", "clipboard-shim.log")
}

export type ClipboardShimDeps = {
  /** Environment to read and mutate. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Remote detector seam. Defaults to the tunnel's `isRemote`. */
  isRemote?: (env: NodeJS.ProcessEnv) => boolean
  /** Tunnel resolver seam. Defaults to the tunnel's `resolveTunnel`. */
  resolveTunnel?: (env: NodeJS.ProcessEnv) => RemoteEndpoint
  /**
   * Resolve an absolute binary path from a PATH string. Defaults to a real
   * filesystem lookup that skips `wrapperDir`. Injected by tests.
   */
  resolveBinary?: (name: string, path: string, wrapperDir: string) => string | undefined
}

export type ClipboardShimResult = {
  installed: boolean
  dir?: string
  reason?: string
  detail?: string
}

/** `0` or `false` disables, exactly like the image-paste options. */
export const isDisabled = (env: NodeJS.ProcessEnv): boolean => {
  const raw = env[DISABLE_ENV]
  return raw === "0" || raw === "false"
}

/** Single-quote a value for POSIX sh: `'` becomes `'\''`. */
export const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`

/**
 * Find a real binary on `path`, skipping `wrapperDir` so a shim installed by a
 * previous run can never be mistaken for the real tool and recurse.
 */
export function resolveBinary(name: string, path: string, wrapperDir: string): string | undefined {
  const skip = wrapperDir.replace(/\/+$/, "")
  for (const entry of path.split(delimiter)) {
    if (!entry) continue
    const dir = entry.replace(/\/+$/, "") || "/"
    if (dir === skip) continue
    const candidate = join(dir, name)
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // An unreadable entry is just not a candidate. Deliberately silent at
      // normal verbosity, but observable when debug reporting is enabled.
      reportDebug("clipboard.shim", "PATH entry unreadable while resolving the real clipboard tool")
    }
  }
  return undefined
}

/** The ssh options shared with `requestRemoteClipboard` in `src/tunnel/index.ts`. */
const SSH_OPTS = [
  "-o", "BatchMode=yes",
  "-o", "IdentitiesOnly=yes",
  "-o", "ClearAllForwardings=yes",
  "-o", "LogLevel=ERROR",
  "-o", "StrictHostKeyChecking=accept-new",
  "-o", "ServerAliveInterval=15",
  "-o", "ServerAliveCountMax=2",
]

/** The direct-hop multiplexing options, mirroring the tunnel's CONTROL_OPTS. */
const CONTROL_OPTS = [
  "-o", "ControlMaster=auto",
  "-o", "ControlPersist=300",
  "-o", `ControlPath=${join(homedir(), ".ssh", "lacode-cm-%C")}`,
]

/**
 * Build the ssh argument list for the `clipboard-image` verb. The direct
 * (`user@host`) vs legacy (`-p <port> user@localhost`) choice, the key, the
 * options and the ConnectTimeout all mirror `requestRemoteClipboard`.
 */
export function sshArgs(tunnel: RemoteEndpoint): string[] {
  const connect = ["-o", `ConnectTimeout=${Math.max(1, Math.round(tunnel.connectTimeoutMs / 1000))}`]
  const common = [...SSH_OPTS, ...connect, "-i", tunnel.identityFile]
  if (tunnel.host) {
    return [...common, ...CONTROL_OPTS, `${tunnel.user}@${tunnel.host}`, "--", CLIPBOARD_REQUEST_VERB]
  }
  return [...common, "-p", String(tunnel.port), `${tunnel.user}@localhost`, "--", CLIPBOARD_REQUEST_VERB]
}

/**
 * The body shared by both wrappers. `$@` is the original argv, `$1` the first
 * argument. `FETCH` is `true`/`false` at generation time: whether this wrapper
 * should try the remote fetch for the current argv. On a served image the
 * base64 is decoded to a temp file and only `cat`-ed after a clean decode, so a
 * failed decode never leaks partial bytes; any failure falls back to the real
 * binary (or exits 0 with no output when there is none, letting opencode try
 * the next tool).
 */
function wrapperBody(opts: {
  fetch: string
  real: string | undefined
  sshArgs: string[]
  env?: NodeJS.ProcessEnv
}): string {
  const env = opts.env ?? process.env
  const ssh = ["ssh", ...opts.sshArgs].map(shellQuote).join(" ")
  const real = opts.real ? shellQuote(opts.real) : ""
  const logFile = shimLogPath(env)
  const logDir = dirname(logFile)
  return `#!/bin/sh
# Generated by lacode's remote clipboard shim. Do not edit.
set -u

fetch=$(${opts.fetch})
real=${real}
log_dir=${shellQuote(logDir)}
log_file=${shellQuote(logFile)}

# Best-effort diagnostics: never writes stdout (reserved for image bytes),
# never changes the exit status, never blocks the paste. One tab-separated
# line: UTC timestamp, hop, code, detail. Capped at 256 KiB.
log_diag() {
  log_hop=$1
  log_code=$2
  log_detail=$3
  { mkdir -p "$log_dir" 2>/dev/null
    log_size=$(wc -c < "$log_file" 2>/dev/null || printf '0')
    log_size=$(printf '%s' "$log_size" | tr -d ' ')
    log_size=\${log_size:-0}
    [ "$log_size" -gt 262144 ] && : > "$log_file" 2>/dev/null
    printf '%s\\t%s\\t%s\\t%s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$log_hop" "$log_code" "$(printf '%.240s' "$log_detail")" >> "$log_file" 2>/dev/null
  } || true
}

if [ "$fetch" = true ]; then
  out=
  trap 'if [ -n "$out" ]; then rm -f "$out"; fi' EXIT HUP INT TERM
  out=$(mktemp 2>/dev/null) || { out=; log_diag mktemp-failed "no-temp-file" ""; }
  if [ -n "$out" ]; then
    ssh_status=0
    resp=$(${ssh} 2>/dev/null) || ssh_status=$?
    if [ "$ssh_status" -ne 0 ]; then
      log_diag ssh-failed "exit=$ssh_status" ""
    elif [ -z "$resp" ]; then
      log_diag ssh-empty "no-output" ""
    fi
    case "$resp" in
      '{"ok":true,'*)
        data=\${resp#*'"data":"'}
        data=\${data%'"}'}
        if printf '%s' "$data" | base64 -d > "$out" 2>/dev/null; then
          cat "$out"
          rm -f "$out"
          out=
          exit 0
        else
          log_diag decode-failed "base64" "len=\${#data}"
        fi
        ;;
      '{"ok":false,'*) log_diag remote-denied "response" "$(printf '%.240s' "$resp")" ;;
    esac
    rm -f "$out"
    out=
  fi
fi

if [ -n "$real" ] && [ -x "$real" ]; then
  exec "$real" "$@"
fi
exit 0
`
}

/** `wl-paste`: fetch only for an image/png request, else delegate. */
export function wlPasteScript(
  tunnel: RemoteEndpoint,
  real: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return wrapperBody({
    fetch: `case "$*" in *image/png*) echo true ;; *) echo false ;; esac`,
    real,
    sshArgs: sshArgs(tunnel),
    env,
  })
}

/** `xclip`: fetch only for an image output request, else delegate. */
export function xclipScript(
  tunnel: RemoteEndpoint,
  real: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return wrapperBody({
    fetch: `case "$*" in *image/png*) case " $* " in *' -o '*|*' --output '*) echo true ;; *) echo false ;; esac ;; *) echo false ;; esac`,
    real,
    sshArgs: sshArgs(tunnel),
    env,
  })
}

/**
 * Install the wrappers. Synchronous and never throws: every failure degrades
 * to "not installed", leaving local paste and the rest of the TUI untouched.
 */
export function installClipboardShim(deps: ClipboardShimDeps = {}): ClipboardShimResult {
  try {
    const env = deps.env ?? process.env
    if (isDisabled(env)) return { installed: false, reason: "disabled" }

    const isRemoteFn = deps.isRemote ?? realIsRemote
    if (!isRemoteFn(env)) return { installed: false, reason: "local" }

    const resolveTunnelFn = deps.resolveTunnel ?? realResolveTunnel
    const tunnel = resolveTunnelFn(env)
    if (!tunnel || !tunnel.user) return { installed: false, reason: "no-tunnel" }

    const dataHome = env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share")
    const dir = join(dataHome, SHIM_REL_DIR)
    mkdirSync(dir, { recursive: true })

    const path = env.PATH ?? ""
    const find = deps.resolveBinary ?? resolveBinary
    const realWlPaste = find("wl-paste", path, dir)
    const realXclip = find("xclip", path, dir)

    const write = (name: string, body: string): void => {
      const target = join(dir, name)
      writeFileSync(target, body, { mode: 0o755 })
      chmodSync(target, 0o755)
    }
    write("wl-paste", wlPasteScript(tunnel, realWlPaste, env))
    write("xclip", xclipScript(tunnel, realXclip, env))

    // Prepend once, idempotently: a repeated call must not stack duplicates.
    const entries = path.split(delimiter).filter((entry) => entry !== "" && entry !== dir)
    env.PATH = [dir, ...entries].join(delimiter)

    return { installed: true, dir }
  } catch (error) {
    return {
      installed: false,
      reason: "error",
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}

/** A single parsed line from the shim diagnostics file. */
export interface ShimLogEntry {
  at: string
  hop: string
  code: string
  detail: string
}

/** Parse one tab-separated diagnostics line; null when it is malformed. */
export function parseShimLogLine(line: string): ShimLogEntry | null {
  const fields = line.split("\t")
  if (fields.length < 4) return null
  const [at, hop, code, detail] = fields
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(at)) return null
  return { at, hop, code, detail }
}

/**
 * Read the shim diagnostics file, returning the last `limit` (default 20)
 * well-formed entries in file order. A missing/unreadable file yields [].
 * When `maxAgeMs` is given, entries older than that many milliseconds are
 * dropped.
 */
export function readShimLogEntries(
  path: string,
  opts?: { maxAgeMs?: number; limit?: number },
): ShimLogEntry[] {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return []
  }
  const maxAgeMs = opts?.maxAgeMs
  const now = Date.now()
  const entries: ShimLogEntry[] = []
  for (const line of text.split("\n")) {
    if (!line) continue
    const entry = parseShimLogLine(line)
    if (!entry) continue
    if (maxAgeMs !== undefined) {
      const at = Date.parse(entry.at)
      if (!Number.isFinite(at) || now - at > maxAgeMs) continue
    }
    entries.push(entry)
  }
  const limit = opts?.limit ?? 20
  return entries.slice(-limit)
}

/** Map a diagnostics entry to a user-facing message and reporter level. */
export function shimHopMessage(entry: ShimLogEntry): { message: string; level: "error" | "warn" | "debug" } {
  const { hop, code, detail } = entry
  if (hop === "ssh-failed") {
    if (code === "exit=255") {
      return {
        message:
          "Image paste failed: ssh to the desktop could not connect (exit 255) — check the tunnel (lacode tunnel preflight, docs/TUNNEL.md)",
        level: "error",
      }
    }
    return { message: `Image paste failed: ssh to the desktop exited ${code}`, level: "error" }
  }
  if (hop === "ssh-empty") {
    return { message: "Image paste failed: the desktop returned no clipboard response", level: "error" }
  }
  if (hop === "remote-denied") {
    if (detail.includes('"error":"denied"')) {
      return {
        message:
          "Desktop refused the clipboard request — set LACODE_RECEIVE_CLIPBOARD=1 in ~/.config/opencode/receive.env on the desktop",
        level: "warn",
      }
    }
    if (detail.includes('"error":"no-image"')) {
      return { message: "No image on the desktop clipboard", level: "warn" }
    }
    if (detail.includes('"error":"too-large"')) {
      return {
        message: "Image too large for the desktop clipboard cap (LACODE_IMAGE_MAX_BYTES)",
        level: "warn",
      }
    }
    return { message: `Desktop refused the clipboard request: ${detail}`, level: "warn" }
  }
  if (hop === "decode-failed") {
    return { message: "Clipboard image corrupted in transit (base64 decode failed)", level: "error" }
  }
  if (hop === "mktemp-failed") {
    return { message: "Could not create a temp file for the clipboard image", level: "error" }
  }
  const collapsed = `${hop} ${code} ${detail}`.replace(/\s+/g, " ").trim()
  return { message: `Clipboard shim failed: ${collapsed}`, level: "warn" }
}

export default installClipboardShim
