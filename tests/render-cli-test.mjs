import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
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

test("bare render → exit 0, stdout includes generic", async () => {
  const result = runLacode(["render"])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(output.includes("generic"), `stdout must include "generic", got: ${output}`)
})

test("render --target generic --dry-run --out <tmp> → exit 0, tmp dir empty, stdout mentions instructions path", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  const result = runLacode(["render", "--target", "generic", "--dry-run", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(output.includes(".lacode/render/generic/instructions.md"),
    `stdout must mention instructions path, got: ${output}`)
  // tmp dir should be empty (no files created)
  const files = await import("node:fs/promises")
    .then((mod) => mod.default.readdir(tmpDir))
  assert.strictEqual(files.length, 0, `tmp dir should be empty, got: ${files}`)
})

test("render --target generic --out <tmp> → exit 0; <tmp>/.lacode/render/generic/instructions.md exists", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  const result = runLacode(["render", "--target", "generic", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const instrPath = join(tmpDir, ".lacode", "render", "generic", "instructions.md")
  const exists = existsSync(instrPath)
  assert.strictEqual(exists, true, `instructions.md must exist`)
  const instrContent = readFileSync(instrPath, "utf8")
  assert.ok(instrContent.includes("<!-- lacode:render target=generic"), "must contain marker")
  // Also check AGENTS.md pointer exists
  const agentsPath = join(tmpDir, "AGENTS.md")
  const agentsExists = existsSync(agentsPath)
  assert.strictEqual(agentsExists, true, `AGENTS.md must exist`)
  const agentsContent = readFileSync(agentsPath, "utf8")
  assert.ok(agentsContent.includes("Before each task, read and follow .lacode/render/generic/instructions.md"),
    `AGENTS.md must contain pointer line`)
})

test("render --target generic --out <tmp> re-run → exit 0 and both files byte-identical", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  // First run
  await new Promise((resolve) => {
    runLacode(["render", "--target", "generic", "--out", tmpDir])
    resolve()
  })
  // Second run
  const result = runLacode(["render", "--target", "generic", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0 on re-run, got ${result.status}`)
  // Check byte-identical
  const instrPath = join(tmpDir, ".lacode", "render", "generic", "instructions.md")
  const instrContent1 = readFileSync(instrPath, "utf8")
  // Run again and read
  await new Promise((resolve) => {
    runLacode(["render", "--target", "generic", "--out", tmpDir])
    resolve()
  })
  const instrContent2 = readFileSync(instrPath, "utf8")
  assert.strictEqual(instrContent1, instrContent2, "files must be byte-identical after re-run")
  // Check AGENTS.md too
  const agentsPath = join(tmpDir, "AGENTS.md")
  const agentsContent1 = readFileSync(agentsPath, "utf8")
  await new Promise((resolve) => {
    runLacode(["render", "--target", "generic", "--out", tmpDir])
    resolve()
  })
  const agentsContent2 = readFileSync(agentsPath, "utf8")
  assert.strictEqual(agentsContent1, agentsContent2, "AGENTS.md must be byte-identical after re-run")
})

test("render --target nope → exit 2", async () => {
  const result = runLacode(["render", "--target", "nope"])
  assert.strictEqual(result.status, 2, `expected exit 2, got ${result.status}`)
})

test("render --all --dry-run --out <tmp> → exit 0 and mentions generic", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  const result = runLacode(["render", "--all", "--dry-run", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(output.includes("generic"), `stdout must mention generic, got: ${output}`)
})

test("render --target generic --dry-run --out <tmp> reports pointer-current when pointer exists among other content", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  const agentsPath = join(tmpDir, "AGENTS.md")
  const pointer =
    "Before each task, read and follow .lacode/render/generic/instructions.md (LaCode instructions for this agent)."
  writeFileSync(agentsPath, `# Project rules\n\n${pointer}\n\n- keep changes small\n`)

  const result = runLacode(["render", "--target", "generic", "--dry-run", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(
    output.includes("pointer-current AGENTS.md"),
    `stdout must report pointer-current when line is present with other content, got: ${output}`,
  )
  assert.ok(
    !output.includes("\npointer AGENTS.md"),
    `stdout must not report missing pointer when line is present, got: ${output}`,
  )

  // dry-run must not mutate the file
  assert.strictEqual(
    readFileSync(agentsPath, "utf8"),
    `# Project rules\n\n${pointer}\n\n- keep changes small\n`,
  )
})

test("render --target generic --dry-run --out <tmp> reports pointer when pointer line is absent", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  const agentsPath = join(tmpDir, "AGENTS.md")
  writeFileSync(agentsPath, "# Project rules\n\nNo lacode pointer yet\n")

  const result = runLacode(["render", "--target", "generic", "--dry-run", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(
    output.includes("pointer AGENTS.md"),
    `stdout must report pointer when line is absent, got: ${output}`,
  )
  assert.ok(
    !output.includes("pointer-current AGENTS.md"),
    `stdout must not report pointer-current when line is absent, got: ${output}`,
  )
})

test("render --target generic --stdout --out <tmp> prints exactly the pointer line even when AGENTS.md already exists with extra content", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  const agentsPath = join(tmpDir, "AGENTS.md")
  const pointer =
    "Before each task, read and follow .lacode/render/generic/instructions.md (LaCode instructions for this agent)."
  const existing = `# Project rules\n\n${pointer}\n\n- keep changes small\nEXTRA_EXISTING_CONTENT\n`
  writeFileSync(agentsPath, existing)

  const result = runLacode(["render", "--target", "generic", "--stdout", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(
    output.includes(`=== AGENTS.md (pointer) ===\n${pointer}\n`),
    `stdout pointer section must be exactly the pointer line, got: ${output}`,
  )
  assert.ok(!output.includes("EXTRA_EXISTING_CONTENT"), `stdout must not print existing file content, got: ${output}`)
  assert.ok(!output.includes("# Project rules"), `stdout must not print existing file content, got: ${output}`)
  assert.ok(!output.includes("- keep changes small"), `stdout must not print existing file content, got: ${output}`)
  // --stdout must not mutate the file
  assert.strictEqual(readFileSync(agentsPath, "utf8"), existing)
})

test("render --target opencode without opencode detection → skipped, no files written, exit 0", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  const result = runLacode(["render", "--target", "opencode", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(
    output.includes("skip opencode (not detected:"),
    `stdout must indicate opencode skipped, got: ${output}`,
  )
  assert.strictEqual(
    existsSync(join(tmpDir, ".lacode", "opencode", "injected.json")),
    false,
    "injected.json must not be written without detection",
  )
  assert.strictEqual(
    existsSync(join(tmpDir, ".lacode", "render", "opencode", "injected.json")),
    false,
    "old injected.json path must not be written",
  )
})

test("render --target opencode with opencode.json → writes .lacode/opencode/injected.json, exit 0", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  writeFileSync(join(tmpDir, "opencode.json"), "{}\n")
  const result = runLacode(["render", "--target", "opencode", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(!output.includes("skip opencode"), `stdout must not skip opencode, got: ${output}`)
  const injectedPath = join(tmpDir, ".lacode", "opencode", "injected.json")
  assert.strictEqual(existsSync(injectedPath), true, "injected.json must exist at .lacode/opencode/injected.json")
  assert.ok(readFileSync(injectedPath, "utf8").includes("<!-- lacode:render target=opencode"), "must contain marker")
})

test("render --target opencode with .opencode dir → writes .lacode/opencode/injected.json, exit 0", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  mkdirSync(join(tmpDir, ".opencode"), { recursive: true })
  const result = runLacode(["render", "--target", "opencode", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  assert.strictEqual(
    existsSync(join(tmpDir, ".lacode", "opencode", "injected.json")),
    true,
    "injected.json must exist when .opencode dir present",
  )
})

test("render --target opencode with opencode.jsonc → writes .lacode/opencode/injected.json, exit 0", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  writeFileSync(join(tmpDir, "opencode.jsonc"), "{}\n")
  const result = runLacode(["render", "--target", "opencode", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(!output.includes("skip opencode"), `stdout must not skip opencode, got: ${output}`)
  assert.strictEqual(
    existsSync(join(tmpDir, ".lacode", "opencode", "injected.json")),
    true,
    "injected.json must exist when opencode.jsonc present",
  )
})

test("render --check --target opencode without detection → clean, exit 0, no missing", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  const result = runLacode(["render", "--check", "--target", "opencode", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(!output.includes("missing"), `stdout must not report missing, got: ${output}`)
  assert.ok(!output.includes("drift"), `stdout must not report drift, got: ${output}`)
})

test("render --target generic in dir with no detection files → still renders (non-conditional regression)", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  const result = runLacode(["render", "--target", "generic", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  assert.strictEqual(
    existsSync(join(tmpDir, ".lacode", "render", "generic", "instructions.md")),
    true,
    "generic instructions must be written without detection files",
  )
})

test("render --target opencode --stdout without detection → skip line, no artifact printed", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  const result = runLacode(["render", "--target", "opencode", "--stdout", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(output.includes("skip opencode (not detected:"), `stdout must indicate skip, got: ${output}`)
  assert.ok(!output.includes("=== .lacode/opencode/injected.json ==="), `stdout must not print artifact, got: ${output}`)
})

test("render --target opencode --dry-run without detection → skip line, nothing written", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lacode-render-"))
  const result = runLacode(["render", "--target", "opencode", "--dry-run", "--out", tmpDir])
  assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}`)
  const output = result.stdout || ""
  assert.ok(output.includes("skip opencode (not detected:"), `stdout must indicate skip, got: ${output}`)
  assert.strictEqual(
    existsSync(join(tmpDir, ".lacode", "opencode", "injected.json")),
    false,
    "dry-run must not write injected.json",
  )
})
