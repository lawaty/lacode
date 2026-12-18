import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { resolveContextDir, resolveVocabPath } from "../src/lib/context-path.ts"
import { CONTEXT_DIR, LEGACY_CONTEXT_DIR } from "../src/lib/context-dir.ts"

function mkroot() {
  return mkdtempSync(join(tmpdir(), "lacode-context-path-"))
}

test("resolveContextDir defaults to current dir when neither exists", () => {
  const root = mkroot()
  try {
    assert.equal(resolveContextDir(root), CONTEXT_DIR)
    assert.equal(resolveVocabPath(root), join(root, CONTEXT_DIR, "vocab.md"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("resolveContextDir prefers current dir when it exists", () => {
  const root = mkroot()
  try {
    mkdirSync(join(root, CONTEXT_DIR), { recursive: true })
    assert.equal(resolveContextDir(root), CONTEXT_DIR)
    assert.equal(resolveVocabPath(root), join(root, CONTEXT_DIR, "vocab.md"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("resolveContextDir falls back to legacy when only legacy exists", () => {
  const root = mkroot()
  try {
    mkdirSync(join(root, LEGACY_CONTEXT_DIR), { recursive: true })
    assert.equal(resolveContextDir(root), LEGACY_CONTEXT_DIR)
    assert.equal(resolveVocabPath(root), join(root, LEGACY_CONTEXT_DIR, "vocab.md"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("resolveContextDir prefers current dir when both exist", () => {
  const root = mkroot()
  try {
    mkdirSync(join(root, CONTEXT_DIR), { recursive: true })
    mkdirSync(join(root, LEGACY_CONTEXT_DIR), { recursive: true })
    // Put a marker only in legacy to prove resolution picks current path.
    writeFileSync(join(root, LEGACY_CONTEXT_DIR, "vocab.md"), "- legacy\n")
    writeFileSync(join(root, CONTEXT_DIR, "vocab.md"), "- current\n")
    assert.equal(resolveContextDir(root), CONTEXT_DIR)
    assert.equal(resolveVocabPath(root), join(root, CONTEXT_DIR, "vocab.md"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
