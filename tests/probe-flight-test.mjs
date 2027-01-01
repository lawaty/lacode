import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { test } from "node:test"
import assert from "node:assert/strict"

const mod = await import("../src/lib/probe-flight.ts")
const { acquireProbeLock, probeStampKey, shouldSkipProbeStamp, writeProbeStamp, PROBE_LOCK_DIR, PROBE_STAMP_FILE } = mod

function tmp() { return mkdtempSync(join(tmpdir(), "probe-flight-")) }

test("acquire lock first true, second false, after release true", () => {
  const dir = tmp()
  try {
    const a = acquireProbeLock(dir)
    assert.equal(a.acquired, true)
    const b = acquireProbeLock(dir, { pid: 99999 })
    assert.equal(b.acquired, false)
    a.release()
    const c = acquireProbeLock(dir, { pid: 12345 })
    assert.equal(c.acquired, true)
    c.release()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("stale lock: dead pid + old mtime succeeds; fresh alive pid refuses", () => {
  const dir = tmp()
  try {
    const lockDir = join(dir, PROBE_LOCK_DIR)
    mkdirSync(dir, { recursive: true })
    mkdirSync(lockDir)
    writeFileSync(join(lockDir, "pid"), "999999")
    const old = Date.now() - 20 * 60_000
    utimesSync(lockDir, new Date(old), new Date(old))
    const a = acquireProbeLock(dir, { pid: 12345, staleMs: 10 * 60_000 })
    assert.equal(a.acquired, true)
    a.release()
    // fresh alive pid lock refuses
    const lockDir2 = join(dir, PROBE_LOCK_DIR)
    mkdirSync(lockDir2)
    writeFileSync(join(lockDir2, "pid"), String(process.pid))
    const b = acquireProbeLock(dir, { pid: 99998, staleMs: 10 * 60_000 })
    assert.equal(b.acquired, false)
    // cleanup
    rmSync(lockDir2, { recursive: true, force: true })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("stamp: missing false; write then same key within window true; different key false; advanced now false", () => {
  const dir = tmp()
  try {
    const key = probeStampKey(["a", "b"])
    assert.equal(shouldSkipProbeStamp(dir, key), false)
    const now = 1000
    writeProbeStamp(dir, key, now)
    assert.equal(shouldSkipProbeStamp(dir, key, { now: () => now + 100 }), true)
    assert.equal(shouldSkipProbeStamp(dir, "other", { now: () => now + 100 }), false)
    assert.equal(shouldSkipProbeStamp(dir, key, { now: () => now + 20 * 60_000, windowMs: 10 * 60_000 }), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
