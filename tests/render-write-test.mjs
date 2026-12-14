import { strict as assert } from "node:assert"
import { test } from "node:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
  RENDER_MARKER_PREFIX,
  planWrites,
  applyPlan,
  checkPlan,
  appendPointer,
  hasPointerLine,
} from "../src/lib/render/write.ts"

test("RENDER_MARKER_PREFIX is exact", () => {
  assert.equal(RENDER_MARKER_PREFIX, "<!-- lacode:render")
})

test("1. missing file -> write; apply writes exact content", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lacode-render-write-"))
  const content = `${RENDER_MARKER_PREFIX} v1 -->hello\n`
  const plan = planWrites([{ path: "out.md", content }], dir)
  assert.equal(plan.files.length, 1)
  assert.equal(plan.files[0].action, "write")
  assert.equal(plan.files[0].path, "out.md")
  assert.equal(plan.files[0].absPath, join(dir, "out.md"))

  const result = applyPlan(plan)
  assert.deepEqual(result.written, ["out.md"])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.refused, [])
  assert.equal(readFileSync(join(dir, "out.md"), "utf8"), content)
})

test("2. existing marked identical -> skip-current; apply does not rewrite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lacode-render-write-"))
  const content = `${RENDER_MARKER_PREFIX} -->\nidentical\n`
  writeFileSync(join(dir, "out.md"), content)

  const plan = planWrites([{ path: "out.md", content }], dir)
  assert.equal(plan.files[0].action, "skip-current")

  const result = applyPlan(plan)
  assert.deepEqual(result.skipped, ["out.md"])
  assert.deepEqual(result.written, [])
  assert.equal(readFileSync(join(dir, "out.md"), "utf8"), content)
})

test("3. existing marked different -> write; apply overwrites", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lacode-render-write-"))
  writeFileSync(join(dir, "out.md"), `${RENDER_MARKER_PREFIX} -->\nold\n`)
  const content = `${RENDER_MARKER_PREFIX} -->\nnew\n`

  const plan = planWrites([{ path: "out.md", content }], dir)
  assert.equal(plan.files[0].action, "write")

  const result = applyPlan(plan)
  assert.deepEqual(result.written, ["out.md"])
  assert.equal(readFileSync(join(dir, "out.md"), "utf8"), content)
})

test("4. existing unmarked -> refuse-unmarked; apply without force refuses, with force overwrites", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lacode-render-write-"))
  const original = "hand-written, do not touch\n"
  writeFileSync(join(dir, "out.md"), original)
  const content = `${RENDER_MARKER_PREFIX} -->\nrendered\n`

  const plan = planWrites([{ path: "out.md", content }], dir)
  assert.equal(plan.files[0].action, "refuse-unmarked")

  const refusedResult = applyPlan(plan)
  assert.deepEqual(refusedResult.refused, ["out.md"])
  assert.deepEqual(refusedResult.written, [])
  assert.equal(readFileSync(join(dir, "out.md"), "utf8"), original)

  const forcedResult = applyPlan(plan, { force: true })
  assert.deepEqual(forcedResult.written, ["out.md"])
  assert.deepEqual(forcedResult.refused, [])
  assert.equal(readFileSync(join(dir, "out.md"), "utf8"), content)
})

test("5. checkPlan statuses: missing, current, drift, unmarked-conflict", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lacode-render-write-"))
  const marked = (body) => `${RENDER_MARKER_PREFIX} -->\n${body}\n`

  writeFileSync(join(dir, "current.md"), marked("same"))
  writeFileSync(join(dir, "drift.md"), marked("old"))
  writeFileSync(join(dir, "unmarked.md"), "plain\n")

  const plan = planWrites(
    [
      { path: "missing.md", content: marked("missing") },
      { path: "current.md", content: marked("same") },
      { path: "drift.md", content: marked("new") },
      { path: "unmarked.md", content: marked("unmarked") },
    ],
    dir,
  )

  const checks = checkPlan(plan)
  const byPath = Object.fromEntries(checks.map((c) => [c.path, c.status]))
  assert.equal(byPath["missing.md"], "missing")
  assert.equal(byPath["current.md"], "current")
  assert.equal(byPath["drift.md"], "drift")
  assert.equal(byPath["unmarked.md"], "unmarked-conflict")
})

test("6a. appendPointer creates absent file with exactly the line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lacode-render-write-"))
  const file = join(dir, "pointer.txt")
  const line = "@import 'generated.md'"

  const first = appendPointer(file, line)
  assert.deepEqual(first, { changed: true })
  assert.equal(readFileSync(file, "utf8"), line + "\n")

  const before = readFileSync(file)
  const second = appendPointer(file, line)
  assert.deepEqual(second, { changed: false })
  assert.ok(readFileSync(file).equals(before), "second call must be byte-identical")
})

test("6b. appendPointer appends to existing file preserving prior bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lacode-render-write-"))
  const file = join(dir, "existing.txt")
  const original = "first line\nsecond line\n"
  writeFileSync(file, original)
  const line = "@import 'generated.md'"

  const result = appendPointer(file, line)
  assert.deepEqual(result, { changed: true })
  assert.equal(readFileSync(file, "utf8"), original + line + "\n")
})

test("6c. appendPointer exact-line match does not duplicate (incl. CRLF)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lacode-render-write-"))
  const file = join(dir, "crlf.txt")
  const line = "@import 'generated.md'"
  const original = `other\r\n${line}\r\n`
  writeFileSync(file, original)

  const result = appendPointer(file, line)
  assert.deepEqual(result, { changed: false })
  assert.equal(readFileSync(file, "utf8"), original)
})

test("7. nested relative path is created under baseDir", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lacode-render-write-"))
  const content = `${RENDER_MARKER_PREFIX} -->\nnested\n`
  const rel = join("a", "b", "c.md")

  const plan = planWrites([{ path: rel, content }], dir)
  assert.equal(plan.files[0].absPath, join(dir, rel))

  const result = applyPlan(plan)
  assert.deepEqual(result.written, [rel])
  assert.equal(readFileSync(join(dir, rel), "utf8"), content)

  // appendPointer also creates parent dirs for an absent nested file
  const ptrFile = join(dir, "x", "y", "ptr.txt")
  const ptrLine = "@import 'generated.md'"
  assert.equal(existsSync(ptrFile), false)
  const ptrResult = appendPointer(ptrFile, ptrLine)
  assert.deepEqual(ptrResult, { changed: true })
  assert.equal(readFileSync(ptrFile, "utf8"), ptrLine + "\n")
})

test("8. hasPointerLine detects exact line presence (extra content, missing file, absent line)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lacode-render-write-"))
  const file = join(dir, "AGENTS.md")
  const line = "Before each task, read and follow .lacode/render/generic/instructions.md"

  assert.equal(hasPointerLine(file, line), false)

  writeFileSync(file, `# Notes\n\n${line}\n\nMore content\n`)
  assert.equal(hasPointerLine(file, line), true)

  writeFileSync(file, "# Notes\nNo pointer here\n")
  assert.equal(hasPointerLine(file, line), false)

  writeFileSync(file, `# Notes\r\n${line}\r\n`)
  assert.equal(hasPointerLine(file, line), true)
})
