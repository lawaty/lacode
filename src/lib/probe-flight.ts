import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const PROBE_LOCK_DIR = "validation.lock"
export const PROBE_STAMP_FILE = "validation-stamp.json"
export const PROBE_LOCK_STALE_MS = 10 * 60_000
export const PROBE_STAMP_WINDOW_MS = 10 * 60_000

type Lock = { acquired: true; release: () => void } | { acquired: false; reason: string }

const pidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

export function acquireProbeLock(dir: string, opts: { now?: () => number; staleMs?: number; pid?: number } = {}): Lock {
  const now = opts.now ?? Date.now
  const staleMs = opts.staleMs ?? PROBE_LOCK_STALE_MS
  const pid = opts.pid ?? process.pid
  const lockDir = join(dir, PROBE_LOCK_DIR)
  const pidFile = join(lockDir, "pid")
  const release = () => {
    try {
      rmSync(lockDir, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* handled below */
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lockDir)
      writeFileSync(pidFile, String(pid))
      return { acquired: true, release }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") return { acquired: false, reason: String(error) }
      let holder = Number.NaN
      try {
        holder = Number(readFileSync(pidFile, "utf8").trim())
      } catch {
        /* no pid yet */
      }
      let age = Number.POSITIVE_INFINITY
      try {
        age = now() - statSync(lockDir).mtimeMs
      } catch {
        /* vanished */
      }
      const alive = Number.isFinite(holder) && pidAlive(holder)
      if (alive && age < staleMs) return { acquired: false, reason: `held by pid ${holder}` }
      release()
    }
  }
  return { acquired: false, reason: "lock busy after takeover" }
}

export const probeStampKey = (models: string[]): string => [...new Set(models)].sort().join("|")

export function shouldSkipProbeStamp(dir: string, key: string, opts: { now?: () => number; windowMs?: number } = {}): boolean {
  const now = opts.now ?? Date.now
  const windowMs = opts.windowMs ?? PROBE_STAMP_WINDOW_MS
  try {
    const stamp = JSON.parse(readFileSync(join(dir, PROBE_STAMP_FILE), "utf8")) as { key?: string; at?: number }
    return stamp?.key === key && now() - Number(stamp?.at ?? 0) < windowMs
  } catch {
    return false
  }
}

export function writeProbeStamp(dir: string, key: string, at = Date.now()): void {
  try {
    mkdirSync(dir, { recursive: true })
    const path = join(dir, PROBE_STAMP_FILE)
    writeFileSync(`${path}.tmp`, JSON.stringify({ key, at }))
    renameSync(`${path}.tmp`, path)
  } catch {
    /* best effort */
  }
}
