import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { PACKAGE_ROOT } from "./package-root.ts"

export const QUICK_REFRESH_WINDOW_MS = 10 * 60 * 1000
export const QUICK_REFRESH_NO_AUTO_ENV = "LACODE_NO_AUTO_REFRESH"

export function quickRefreshDue(
  stampPath: string,
  now = Date.now(),
  windowMs = QUICK_REFRESH_WINDOW_MS,
): boolean {
  try {
    const parsed = JSON.parse(readFileSync(stampPath, "utf8")) as { at?: unknown }
    const at = parsed?.at
    if (typeof at !== "number" || !Number.isFinite(at)) return true
    return now - at >= windowMs
  } catch {
    return true
  }
}

export function resolveRefreshScript(
  home = homedir(),
  packageRoot = PACKAGE_ROOT,
): string | undefined {
  const candidates = [
    join(home, ".local", "lib", "lacode", "refresh-pool.mjs"),
    join(packageRoot, "scripts", "refresh-pool.mjs"),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

export function requestQuickRefresh(deps: {
  dir: string
  now?: number
  env?: NodeJS.ProcessEnv
  spawn?: typeof spawn
  resolve?: typeof resolveRefreshScript
  reason?: string
}): { spawned: boolean; reason: string } {
  const env = deps.env ?? process.env
  // Provenance for the refresh script: model-missing must always scan; capacity
  // may reuse fresh scores. Defaulting to model-missing preserves the original
  // call sites' behavior.
  const trigger = deps.reason ?? "model-missing"
  if (env.NODE_TEST_CONTEXT !== undefined || env[QUICK_REFRESH_NO_AUTO_ENV] === "1") {
    return { spawned: false, reason: "test-or-disabled" }
  }

  const stampPath = join(deps.dir, "refresh-stamp.json")
  const now = deps.now ?? Date.now()
  if (!quickRefreshDue(stampPath, now)) {
    return { spawned: false, reason: "debounced" }
  }

  const resolve = deps.resolve ?? resolveRefreshScript
  const script = resolve()
  if (!script) {
    return { spawned: false, reason: "no-script" }
  }

  try {
    mkdirSync(deps.dir, { recursive: true })
    writeFileSync(stampPath, JSON.stringify({ at: now, reason: trigger }))
  } catch {
    // best-effort stamp write
  }

  try {
    const child = (deps.spawn ?? spawn)(process.execPath, [script, "--max", "20", "--no-retry", "--reason", trigger], {
      detached: true,
      stdio: "ignore",
      env,
    })
    child.unref?.()
    return { spawned: true, reason: "spawned" }
  } catch {
    return { spawned: false, reason: "spawn-failed" }
  }
}
