import { MAP_SPECS, VOCAB_FILE, VOCAB_TEMPLATE, expireProvisionalEntries, parseMapEntries } from "../domain/map-contract.ts"
import type { ProjectKnowledgeRepository } from "./ports.ts"

export async function maintainProjectKnowledge(repository: ProjectKnowledgeRepository, now = Date.now()) {
  const removed: Array<{ file: string; lines: number }> = []
  for (const spec of MAP_SPECS) {
    const text = await repository.readMap(spec.file)
    if (text === undefined) continue
    const resolvable = new Set<string>()
    for (const entry of parseMapEntries(text)) {
      if (entry.marker !== "provisional" || !entry.pointer) continue
      const source = await repository.resolveSource(entry.pointer, entry.section)
      if (source.exists && (entry.section === undefined || source.sectionFound !== false)) {
        resolvable.add(entry.pointer + "\\0" + (entry.section ?? ""))
      }
    }
    const result = expireProvisionalEntries(
      spec.file, text, now,
      (pointer, section) => resolvable.has(pointer + "\\0" + (section ?? "")),
    )
    if (result.removed) {
      await repository.writeMap(spec.file, result.text)
      removed.push({ file: spec.file, lines: result.removed })
    }
  }
  const vocabCreated = await repository.ensureVocabulary()
  if (!vocabCreated && await repository.readMap(VOCAB_FILE) === undefined) {
    await repository.writeMap(VOCAB_FILE, VOCAB_TEMPLATE)
  }
  return { removed, vocabCreated }
}
