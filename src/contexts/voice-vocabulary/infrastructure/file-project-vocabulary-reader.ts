import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { parseProjectVocabulary } from "../domain/vocabulary.ts"
import type { ProjectVocabularyReader } from "../application/ports.ts"

export class FileProjectVocabularyReader implements ProjectVocabularyReader {
  constructor(private readonly projectDirectory: string) {}
  async read(): Promise<{ terms: string[] }> {
    const path = join(this.projectDirectory, ".lacode", "context", "vocab.md")
    try {
      return parseProjectVocabulary(await readFile(path, "utf8"))
    } catch {
      return { terms: [] }
    }
  }
}
