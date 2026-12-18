/**
 * Remote clipboard shim for opencode's native Ctrl+Shift+V image paste.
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
 */

import { mkdirSync, writeFileSync, chmodSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"
import { isRemote as realIsRemote, resolveTunnel as realResolveTunnel } from "../tunnel/index.ts"
import type { TunnelConfig } from "../tunnel/index.ts"
import { CLIPBOARD_REQUEST_VERB } from "../tunnel/clipboard.ts"

/** Env knob matching the image-paste options: `0`/`false` turns the shim off. */
export const DISABLE_ENV = "LACODE_IMAGE_REMOTE_CLIPBOARD"

/** Directory, relative to the data home, that holds the generated wrappers. */
export const SHIM_REL_DIR = join("opencode", "lacode", "clipboard-bin")

export type ClipboardShimDeps = {
  /** Environment to read and mutate. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Remote detector seam. Defaults to the tunnel's `isRemote`. */
  isRemote?: (env: NodeJS.ProcessEnv) => boolean
  /** Tunnel resolver seam. Defaults to the tunnel's `resolveTunnel`. */
  resolveTunnel?: (env: NodeJS.ProcessEnv) => TunnelConfig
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
      // An unreadable entry is just not a candidate.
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
export function sshArgs(tunnel: TunnelConfig): string[] {
  const connect = ["-o", `ConnectTimeout=${Math.max(1, Math.round(tunnel.connectTimeoutMs / 1000))}`]
  const common = [...SSH_OPTS, ...connect, "-i", tunnel.key]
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
}): string {
  const ssh = ["ssh", ...opts.sshArgs].map(shellQuote).join(" ")
  const real = opts.real ? shellQuote(opts.real) : ""
  return `#!/bin/sh
# Generated by lacode's remote clipboard shim. Do not edit.
set -u

fetch=$(${opts.fetch})
real=${real}

if [ "$fetch" = true ]; then
  out=
  trap 'if [ -n "$out" ]; then rm -f "$out"; fi' EXIT HUP INT TERM
  out=$(mktemp 2>/dev/null) || out=
  if [ -n "$out" ]; then
    resp=$(${ssh} 2>/dev/null)
    case "$resp" in
      '{"ok":true,'*)
        data=\${resp#*'"data":"'}
        data=\${data%'"}'}
        if printf '%s' "$data" | base64 -d > "$out" 2>/dev/null; then
          cat "$out"
          rm -f "$out"
          out=
          exit 0
        fi
        ;;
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
export function wlPasteScript(tunnel: TunnelConfig, real: string | undefined): string {
  return wrapperBody({
    fetch: `case "$*" in *image/png*) echo true ;; *) echo false ;; esac`,
    real,
    sshArgs: sshArgs(tunnel),
  })
}

/** `xclip`: fetch only for an image output request, else delegate. */
export function xclipScript(tunnel: TunnelConfig, real: string | undefined): string {
  return wrapperBody({
    fetch: `case "$*" in *image/png*) case " $* " in *' -o '*|*' --output '*) echo true ;; *) echo false ;; esac ;; *) echo false ;; esac`,
    real,
    sshArgs: sshArgs(tunnel),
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
    write("wl-paste", wlPasteScript(tunnel, realWlPaste))
    write("xclip", xclipScript(tunnel, realXclip))

    // Prepend once, idempotently: a repeated call must not stack duplicates.
    const entries = path.split(delimiter).filter((entry) => entry !== "" && entry !== dir)
    env.PATH = [dir, ...entries].join(delimiter)

    return { installed: true, dir }
  } catch {
    return { installed: false, reason: "error" }
  }
}

export default installClipboardShim
