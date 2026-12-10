// quick-refresh: debounced background refresh trigger for missing models.
//
// Run with: node --test tests/quick-refresh-test.mjs

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  QUICK_REFRESH_WINDOW_MS,
  quickRefreshDue,
  requestQuickRefresh,
} from "../src/lib/quick-refresh.ts"

function makeDir() {
  return mkdtempSync(join(tmpdir(), "quick-refresh-"))
}

test("quickRefreshDue is true with no stamp, false inside the window, true after", () => {
  const dir = makeDir()
  try {
    const stampPath = join(dir, "refresh-stamp.json")
    const now = 1_000_000

    assert.equal(quickRefreshDue(stampPath, now), true)

    writeFileSync(stampPath, JSON.stringify({ at: now - QUICK_REFRESH_WINDOW_MS + 1 }))
    assert.equal(quickRefreshDue(stampPath, now), false)

    writeFileSync(stampPath, JSON.stringify({ at: now - QUICK_REFRESH_WINDOW_MS }))
    assert.equal(quickRefreshDue(stampPath, now), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("requestQuickRefresh spawns once then debounces at same now", () => {
  const dir = makeDir()
  try {
    const calls = []
    const fakeSpawn = (cmd, args, options) => {
      calls.push({ cmd, args, options })
      return { unref() {} }
    }
    const now = 2_000_000

    const first = requestQuickRefresh({
      dir,
      now,
      env: {},
      resolve: () => "/fake/refresh-pool.mjs",
      spawn: fakeSpawn,
    })
    assert.deepEqual(first, { spawned: true, reason: "spawned" })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].cmd, process.execPath)
    assert.deepEqual(calls[0].args, ["/fake/refresh-pool.mjs", "--max", "20", "--no-retry", "--reason", "model-missing"])
    assert.equal(calls[0].options.detached, true)
    assert.equal(calls[0].options.stdio, "ignore")

    const second = requestQuickRefresh({
      dir,
      now,
      env: {},
      resolve: () => "/fake/refresh-pool.mjs",
      spawn: fakeSpawn,
    })
    assert.deepEqual(second, { spawned: false, reason: "debounced" })
    assert.equal(calls.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("requestQuickRefresh carries a capacity reason when asked", () => {
  const dir = makeDir()
  try {
    const calls = []
    const fakeSpawn = (cmd, args) => {
      calls.push({ cmd, args })
      return { unref() {} }
    }
    const result = requestQuickRefresh({
      dir,
      now: 3_000_000,
      env: {},
      reason: "capacity",
      resolve: () => "/fake/refresh-pool.mjs",
      spawn: fakeSpawn,
    })
    assert.deepEqual(result, { spawned: true, reason: "spawned" })
    assert.deepEqual(calls[0].args.slice(-2), ["--reason", "capacity"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("requestQuickRefresh does not spawn in test context or when disabled", () => {
  const dir = makeDir()
  try {
    const calls = []
    const fakeSpawn = (...args) => {
      calls.push(args)
      return { unref() {} }
    }

    const testCtx = requestQuickRefresh({
      dir,
      env: { NODE_TEST_CONTEXT: "1" },
      resolve: () => "/fake/refresh-pool.mjs",
      spawn: fakeSpawn,
    })
    assert.deepEqual(testCtx, { spawned: false, reason: "test-or-disabled" })

    const disabled = requestQuickRefresh({
      dir,
      env: { LACODE_NO_AUTO_REFRESH: "1" },
      resolve: () => "/fake/refresh-pool.mjs",
      spawn: fakeSpawn,
    })
    assert.deepEqual(disabled, { spawned: false, reason: "test-or-disabled" })
    assert.equal(calls.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("requestQuickRefresh does not spawn when resolve returns undefined", () => {
  const dir = makeDir()
  try {
    const calls = []
    const fakeSpawn = (...args) => {
      calls.push(args)
      return { unref() {} }
    }

    const result = requestQuickRefresh({
      dir,
      env: {},
      resolve: () => undefined,
      spawn: fakeSpawn,
    })
    assert.deepEqual(result, { spawned: false, reason: "no-script" })
    assert.equal(calls.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
