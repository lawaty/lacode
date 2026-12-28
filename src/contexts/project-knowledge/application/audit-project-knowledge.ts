import { MAP_SPECS, validateMap, validateVocabulary, type KnowledgeIssue } from "../domain/map-contract.ts"
import type { ProjectKnowledgeRepository } from "./ports.ts"

export async function auditProjectKnowledge(repository: ProjectKnowledgeRepository, now = Date.now()) {
  const issues: KnowledgeIssue[] = []
  const maps: Array<{ file: string; entries: number; lines: number }> = []
  for (const spec of MAP_SPECS) {
    const text = await repository.readMap(spec.file)
    if (text === undefined) {
      issues.push({ file: spec.file, kind: "missing", message: "Required navigation map is missing" })
      continue
    }
    const result = validateMap({
      file: spec.file, text, now,
      resolve: (pointer, section) => repository.resolveSource(pointer, section),
    })
    issues.push(...result)
    maps.push({
      file: spec.file,
      entries: (await import("../domain/map-contract.ts")).parseMapEntries(text).length,
      lines: text.split(/\r?\n/).filter(line => line.trim()).length,
    })
  }
  const vocabulary = await repository.readMap("vocab.md")
  if (vocabulary === undefined) issues.push({ file: "vocab.md", kind: "missing", message: "Vocabulary file is missing" })
  else issues.push(...validateVocabulary(vocabulary))
  return { ok: issues.length === 0, issues, maps }
}
