// Production wiring for the one-shot rewrite. These tests construct the REAL
// deps (no fakes) but never run a model: they only check that the scratch dir is
// created, that notify stays off stdout, and that --model overrides the default.
// Run with: node --test tests/vocab-rewrite-defaults-test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { defaultVocabRewriteDeps } from "../src/lib/vocab-rewrite-defaults.ts"

function tempDir() {
  return mkdtempSync(join(tmpdir(), "lacode-defaults-"))
}

test("scratchDir is created under XDG_STATE_HOME", () => {
  const state = tempDir()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = state
  try {
    const deps = defaultVocabRewriteDeps()
    assert.equal(deps.scratchDir, join(state, "lacode", "rewrite-scratch"))
    assert.equal(existsSync(deps.scratchDir), true)
    assert.equal(deps.timeoutMs, 25000)
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    rmSync(state, { recursive: true, force: true })
  }
})

test("notify never writes stdout", () => {
  const deps = defaultVocabRewriteDeps()
  const writes = []
  const originalWrite = process.stdout.write
  const originalPath = process.env.PATH
  // An empty PATH guarantees no real `lacode` is spawned; the child's ENOENT
  // error is swallowed by the notifier's own error listener.
  const empty = tempDir()
  process.env.PATH = empty
  process.stdout.write = (chunk) => {
    writes.push(String(chunk))
    return true
  }
  try {
    deps.notify("LaCode", "rewrite skipped (unknown-workspace)")
  } finally {
    process.stdout.write = originalWrite
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    rmSync(empty, { recursive: true, force: true })
  }
  assert.deepEqual(writes, [])
})

test("--model override is reflected by readDefaultModel", async () => {
  const deps = defaultVocabRewriteDeps({ model: "opencode-go/custom-model" })
  assert.equal(await deps.readDefaultModel(), "opencode-go/custom-model")
})
