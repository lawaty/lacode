import { MAP_SPECS, parseMapEntries, validateMap, validateVocabulary, type KnowledgeIssue } from "../domain/map-contract.ts"
import type { ProjectKnowledgeRepository } from "./ports.ts"

export async function auditProjectKnowledge(repository: ProjectKnowledgeRepository, now = Date.now()) {
  const issues: KnowledgeIssue[] = []
  const maps: Array<{ file: string; entries: number; lines: number }> = []
  const seenRules = new Map<string, string>()
  for (const spec of MAP_SPECS) {
    const text = await repository.readMap(spec.file)
    if (text === undefined) {
      issues.push({ file: spec.file, kind: "missing", message: "Required navigation map is missing" })
      continue
    }
    const entries = parseMapEntries(text)
    const resolved = new Map<string, Awaited<ReturnType<ProjectKnowledgeRepository["resolveSource"]>>>()
    await Promise.all(entries.filter(entry => entry.pointer).map(async entry => {
      const key = entry.pointer + "\\0" + (entry.section ?? "")
      resolved.set(key, await repository.resolveSource(entry.pointer!, entry.section))
    }))
    const result = validateMap({
      file: spec.file, text, now,
      resolve: (pointer, section) => resolved.get(pointer + "\\0" + (section ?? "")) ?? { exists: false },
    })
    issues.push(...result)
    const entries = parseMapEntries(text)
    maps.push({
      file: spec.file,
      entries: entries.length,
      lines: text.split(/\r?\n/).filter(line => line.trim()).length,
    })
    for (const entry of entries) {
      const key = entry.rule.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
      if (key.length < 12) continue
      const prior = seenRules.get(key)
      if (prior) issues.push({
        file: spec.file, line: entry.startLine + 1, kind: "duplicate",
        message: `Same rule already appears in ${prior}; one fact has one home`,
      })
      else seenRules.set(key, spec.file)
    }
  }
  const vocabulary = await repository.readMap("vocab.md")
  if (vocabulary === undefined) issues.push({ file: "vocab.md", kind: "missing", message: "Vocabulary file is missing" })
  else issues.push(...validateVocabulary(vocabulary))
  return { ok: issues.length === 0, issues, maps }
}
