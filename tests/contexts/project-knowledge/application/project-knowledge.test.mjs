import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileProjectKnowledgeRepository } from "../../../../src/contexts/project-knowledge/infrastructure/file-project-knowledge-repository.ts"
import { auditProjectKnowledge } from "../../../../src/contexts/project-knowledge/application/audit-project-knowledge.ts"
import { maintainProjectKnowledge } from "../../../../src/contexts/project-knowledge/application/maintain-project-knowledge.ts"

test("maintenance bootstraps vocabulary and audit reports missing maps", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-knowledge-app-"))
  try {
    const repository = new FileProjectKnowledgeRepository(root)
    const audit = await auditProjectKnowledge(repository)
    assert.equal(audit.ok, false)
    const maintenance = await maintainProjectKnowledge(repository)
    assert.equal(maintenance.vocabCreated, true)
    assert.equal(await repository.readMap("vocab.md"), "# Vocabulary\n")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("audit checks source modification dates and map budgets", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-knowledge-audit-"))
  try {
    await mkdir(join(root, "docs"), { recursive: true })
    await writeFile(join(root, "docs", "architecture.md"), "# Architecture\n\nSource.\n")
    const repository = new FileProjectKnowledgeRepository(root)
    const lines = ["# Architecture"]
    for (let i = 0; i < 151; i++) lines.push("- [binding] Rule " + i + " — See `docs/architecture.md` §Architecture (verified 2026-01-01)")
    await repository.writeMap("architecture.md", lines.join("\n"))
    const result = await auditProjectKnowledge(repository, Date.parse("2026-12-01T00:00:00Z"))
    assert.ok(result.issues.some(issue => issue.kind === "budget"))
    assert.ok(result.issues.some(issue => issue.kind === "stale"))
  } finally { await rm(root, { recursive: true, force: true }) }
})
