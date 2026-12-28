import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileProjectKnowledgeRepository } from "../../../../src/contexts/project-knowledge/infrastructure/file-project-knowledge-repository.ts"

test("writes only owned map files and safely resolves section citations", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-knowledge-"))
  try {
    await mkdir(join(root, "docs"), { recursive: true })
    await writeFile(join(root, "docs", "guide.md"), "# Dispatch\n\nThe dispatch contract.\n")
    const repository = new FileProjectKnowledgeRepository(root)
    await repository.writeMap("architecture.md", "# Architecture\n")
    const source = await repository.resolveSource("docs/guide.md", "Dispatch")
    assert.equal(source.exists, true)
    assert.equal(source.sectionFound, true)
    assert.match(source.text, /dispatch contract/)
    await assert.rejects(() => repository.writeMap("../outside.md", "no"))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("rejects citations that escape the project through paths or symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-knowledge-safe-"))
  const outside = await mkdtemp(join(tmpdir(), "lacode-knowledge-outside-"))
  try {
    await writeFile(join(outside, "secret.md"), "# Secret\n")
    await symlink(outside, join(root, "escape"))
    const repository = new FileProjectKnowledgeRepository(root)
    assert.equal((await repository.resolveSource("../secret.md")).exists, false)
    assert.equal((await repository.resolveSource("escape/secret.md")).exists, false)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test("refuses a context-map directory that is a symlink outside the project", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-map-link-"))
  const outside = await mkdtemp(join(tmpdir(), "lacode-map-target-"))
  try {
    await mkdir(join(root, ".lacode"), { recursive: true })
    await symlink(outside, join(root, ".lacode", "context"))
    const repository = new FileProjectKnowledgeRepository(root)
    await assert.rejects(() => repository.writeMap("architecture.md", "outside"))
    await assert.rejects(() => repository.readMap("architecture.md"))
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test("rejects symlinked map files even when the map directory itself is safe", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-map-file-link-"))
  const outside = await mkdtemp(join(tmpdir(), "lacode-map-file-target-"))
  try {
    await mkdir(join(root, ".lacode", "context"), { recursive: true })
    const secret = join(outside, "architecture.md")
    await writeFile(secret, "private")
    await symlink(secret, join(root, ".lacode", "context", "architecture.md"))
    const repository = new FileProjectKnowledgeRepository(root)
    await assert.rejects(() => repository.readMap("architecture.md"))
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})
