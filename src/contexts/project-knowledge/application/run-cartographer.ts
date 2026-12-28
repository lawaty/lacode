import { auditProjectKnowledge } from "./audit-project-knowledge.ts"
import { maintainProjectKnowledge } from "./maintain-project-knowledge.ts"
import type { CartographerRuntime, ProjectKnowledgeRepository } from "./ports.ts"

export async function runCartographer(input: {
  repository: ProjectKnowledgeRepository
  runtime: CartographerRuntime
  root: string
  mapDirectory: string
  changedFiles: string[]
  mode: "initialize" | "update" | "review"
  now?: () => number
}) {
  const before = await auditProjectKnowledge(input.repository, input.now?.() ?? Date.now())
  const run = await input.runtime.update({
    root: input.root,
    mapDirectory: input.mapDirectory,
    changedFiles: input.changedFiles,
    mode: input.mode,
  })
  const lifecycle = await maintainProjectKnowledge(input.repository, input.now?.() ?? Date.now())
  const audit = await auditProjectKnowledge(input.repository, input.now?.() ?? Date.now())
  return { before, run, lifecycle, audit, ok: audit.ok }
}
