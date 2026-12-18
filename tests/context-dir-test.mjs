import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  CONTEXT_DIR,
  LEGACY_CONTEXT_DIR,
  CONTEXT_DIR_GLOB,
  CONTEXT_DIR_GLOB_ANY,
  LEGACY_CONTEXT_DIR_GLOB,
  LEGACY_CONTEXT_DIR_GLOB_ANY,
} from "../src/lib/context-dir.ts"

assert.equal(CONTEXT_DIR, ".lacode/context", "CONTEXT_DIR must be .lacode/context")
assert.equal(LEGACY_CONTEXT_DIR, ".opencode/context", "LEGACY_CONTEXT_DIR must remain .opencode/context")
assert.equal(CONTEXT_DIR_GLOB, ".lacode/context/**")
assert.equal(CONTEXT_DIR_GLOB_ANY, "*/.lacode/context/**")
assert.equal(LEGACY_CONTEXT_DIR_GLOB, ".opencode/context/**")
assert.equal(LEGACY_CONTEXT_DIR_GLOB_ANY, "*/.opencode/context/**")

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const repoRoot = join(__dirname, "..")
const srcDir = join(repoRoot, "src")

function walkTs(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walkTs(full))
    else if (st.isFile() && full.endsWith(".ts")) out.push(full)
  }
  return out
}

const hits = []
for (const file of walkTs(srcDir)) {
  const rel = file.slice(repoRoot.length + 1).replace(/\\/g, "/")
  const text = readFileSync(file, "utf8")
  if (text.includes(".opencode/context")) {
    // allow only this file
    if (rel === "src/lib/context-dir.ts") continue
    hits.push(rel)
  }
}

assert.deepEqual(hits, [], `literal ".opencode/context" found in src outside src/lib/context-dir.ts: ${hits.join(", ")}`)

console.log("context-dir-test.mjs: all checks passed")
