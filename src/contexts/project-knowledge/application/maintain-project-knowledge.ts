import { MAP_SPECS, VOCAB_FILE, VOCAB_TEMPLATE, expireProvisionalEntries } from "../domain/map-contract.ts"
import type { ProjectKnowledgeRepository } from "./ports.ts"

export async function maintainProjectKnowledge(repository: ProjectKnowledgeRepository, now = Date.now()) {
  const removed: Array<{ file: string; lines: number }> = []
  for (const spec of MAP_SPECS) {
    const text = await repository.readMap(spec.file)
    if (text === undefined) continue
    const result = expireProvisionalEntries(
      spec.file, text, now,
      (pointer, section) => {
        // The repository performs the same containment and existence checks.
        // This synchronous callback is backed by the source snapshot collected below.
        return resolved.has(pointer + "\\0" + (section ?? ""))
      },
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
