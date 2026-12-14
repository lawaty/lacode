import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { mkdirSync } from "node:fs"
import { spawnSync } from "node:child_process"

const REPO = join(import.meta.dirname, "..")

function runLacode(args) {
  const result = spawnSync("node", [join(REPO, "bin", "lacode"), ...args], {
    encoding: "utf8",
    cwd: REPO,
    env: { ...process.env, LACODE_STRIP_TYPECHECKED: "1" },
  })
  return result
}

test("render --check empty tmp → exit 1 and stdout contains missing", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-check-"))
  const result = runLacode(["render", "--check", "--target", "generic", "--out", tmpDir])
  assert.strictEqual(result.status, 1, `expected exit 1, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(output.includes("missing"), `stdout must include "missing", got: ${output}`)
})

test("render --check after rendering → exit 0 and stdout contains current", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-check-"))
  // First render for real
  await new Promise((resolve) => {
    runLacode(["render", "--target", "generic", "--out", tmpDir])
    resolve()
  })
  // Now check
  const result = runLacode(["render", "--check", "--target", "generic", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(output.includes("current"), `stdout must include "current", got: ${output}`)
})

test("render --check after mutating instructions file → exit 1 and stdout contains drift", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-check-"))
  // First render for real
  await new Promise((resolve) => {
    runLacode(["render", "--target", "generic", "--out", tmpDir])
    resolve()
  })
  // Mutate the generated instructions file by appending a byte
  const instrPath = join(tmpDir, ".lacode", "render", "generic", "instructions.md")
  const original = readFileSync(instrPath, "utf8")
  writeFileSync(instrPath, original + "X", "utf8")
  // Now check
  const result = runLacode(["render", "--check", "--target", "generic", "--out", tmpDir])
  assert.strictEqual(result.status, 1, `expected exit 1, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(output.includes("drift"), `stdout must include "drift", got: ${output}`)
})

test("render --check after deleting instructions file → exit 1 and stdout contains missing", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-check-"))
  // First render for real
  await new Promise((resolve) => {
    runLacode(["render", "--target", "generic", "--out", tmpDir])
    resolve()
  })
  // Delete the instructions file sync
  const instrPath = join(tmpDir, ".lacode", "render", "generic", "instructions.md")
  rmSync(instrPath, { recursive: true, force: true })
  // Also remove AGENTS.md if it exists
  const agentsPath = join(tmpDir, "AGENTS.md")
  if (existsSync(agentsPath)) rmSync(agentsPath, { force: true })
  // Now check
  const result = runLacode(["render", "--check", "--target", "generic", "--out", tmpDir])
  assert.strictEqual(result.status, 1, `expected exit 1, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(output.includes("missing"), `stdout must include "missing", got: ${output}`)
})

test("render --check after removing pointer line from AGENTS.md → exit 1 and stdout contains pointer-missing", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-check-"))
  // First render for real
  await new Promise((resolve) => {
    runLacode(["render", "--target", "generic", "--out", tmpDir])
    resolve()
  })
  // Remove the pointer line from AGENTS.md
  const agentsPath = join(tmpDir, "AGENTS.md")
  let agentsContent = readFileSync(agentsPath, "utf8")
  // Remove the pointer line
  agentsContent = agentsContent.replace(
    /Before each task, read and follow \.lacode\/render\/generic\/instructions\.md/g,
    ""
  )
  writeFileSync(agentsPath, agentsContent, "utf8")
  // Now check
  const result = runLacode(["render", "--check", "--target", "generic", "--out", tmpDir])
  assert.strictEqual(result.status, 1, `expected exit 1, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(output.includes("pointer-missing"), `stdout must include "pointer-missing", got: ${output}`)
})

test("render --check with unmarked instructions file → exit 2 and stdout contains unmarked-conflict", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-check-"))
  // Create an unmarked instructions file (no lacode marker)
  const instrDir = join(tmpDir, ".lacode", "render", "generic")
  mkdirSync(instrDir, { recursive: true })
  const instrPath = join(instrDir, "instructions.md")
  writeFileSync(instrPath, "Some random content\n", "utf8")
  // Also create AGENTS.md with a pointer line (so it's not pointer-missing)
  const agentsPath = join(tmpDir, "AGENTS.md")
  writeFileSync(agentsPath, "Before each task, read and follow .lacode/render/generic/instructions.md\n", "utf8")
  // Now check
  const result = runLacode(["render", "--check", "--target", "generic", "--out", tmpDir])
  assert.strictEqual(result.status, 2, `expected exit 2, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(output.includes("unmarked-conflict"), `stdout must include "unmarked-conflict", got: ${output}`)
})

test("render --check precedence: unmarked conflict AND drift → exit 2", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-check-"))
  // First render for real
  await new Promise((resolve) => {
    runLacode(["render", "--target", "generic", "--out", tmpDir])
    resolve()
  })
  // Create an unmarked instructions file (no lacode marker) - this will cause unmarked-conflict
  const instrDir = join(tmpDir, ".lacode", "render", "generic")
  mkdirSync(instrDir, { recursive: true })
  const instrPath = join(instrDir, "instructions.md")
  writeFileSync(instrPath, "Some random content\n", "utf8")
  // Now check - unmarked-conflict should take precedence
  const result = runLacode(["render", "--check", "--target", "generic", "--out", tmpDir])
  assert.strictEqual(result.status, 2, `expected exit 2, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(output.includes("unmarked-conflict"), `stdout must include "unmarked-conflict", got: ${output}`)
})
