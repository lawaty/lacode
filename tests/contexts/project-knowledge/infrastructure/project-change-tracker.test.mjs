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

test("committing a pre-run snapshot preserves changes made while Cartographer is working", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-project-race-"))
  const state = await mkdtemp(join(tmpdir(), "lacode-project-race-state-"))
  try {
    await writeFile(join(root, "source.ts"), "before")
    const tracker = new ProjectChangeTracker(root, state)
    const snapshot = await tracker.capture()
    await tracker.markSnapshot(snapshot)
    const runSnapshot = await tracker.capture()
    await writeFile(join(root, "source.ts"), "changed during map update")
    await tracker.markSnapshot(runSnapshot)
    assert.deepEqual(await tracker.changedFiles(), ["source.ts"])
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(state, { recursive: true, force: true })
  }
})

test("partial Cartographer acknowledgement leaves unprocessed additions and deletions pending", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-project-partial-"))
  const state = await mkdtemp(join(tmpdir(), "lacode-project-partial-state-"))
  try {
    await writeFile(join(root, "keep.ts"), "old")
    await writeFile(join(root, "remove.ts"), "old")
    const tracker = new ProjectChangeTracker(root, state)
    await tracker.markCurrent()
    await writeFile(join(root, "keep.ts"), "new")
    await writeFile(join(root, "add.ts"), "new")
    await rm(join(root, "remove.ts"))
    const snapshot = await tracker.capture()
    await tracker.markSnapshot(snapshot, ["keep.ts"])
    assert.deepEqual(await tracker.changedFiles(), ["add.ts", "remove.ts"])
    await tracker.markSnapshot(snapshot, ["add.ts", "remove.ts"])
    assert.deepEqual(await tracker.changedFiles(), [])
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(state, { recursive: true, force: true })
  }
})
