import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ProjectChangeTracker } from "../../../../src/contexts/project-knowledge/infrastructure/project-change-tracker.ts"

test("tracks changed and deleted project files but excludes generated Cartographer maps", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-project-scan-"))
  const state = await mkdtemp(join(tmpdir(), "lacode-project-state-"))
  try {
    await mkdir(join(root, ".lacode", "context"), { recursive: true })
    await mkdir(join(root, ".opencode"), { recursive: true })
    await writeFile(join(root, ".opencode", "opencode.json"), "{}")
    await writeFile(join(root, "src.ts"), "one")
    await writeFile(join(root, ".lacode", "context", "architecture.md"), "map")
    const tracker = new ProjectChangeTracker(root, state)
    assert.deepEqual(await tracker.changedFiles(), ["src.ts"])
    await tracker.markCurrent()
    assert.deepEqual(await tracker.changedFiles(), [])
    await writeFile(join(root, "src.ts"), "two")
    await rm(join(root, ".lacode", "context", "architecture.md"))
    const changed = await tracker.changedFiles()
    assert.deepEqual(changed, ["src.ts"])
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(state, { recursive: true, force: true })
  }
})
