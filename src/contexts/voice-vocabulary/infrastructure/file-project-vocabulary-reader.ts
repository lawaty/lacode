import { deriveProjectVocabulary } from "./project-vocabulary-reader.ts"
import type { ProjectVocabularyReader } from "../application/ports.ts"

export class FileProjectVocabularyReader implements ProjectVocabularyReader {
  constructor(private readonly projectDirectory: string) {}
  async read(): Promise<{ terms: string[] }> {
    try {
      return { terms: await deriveProjectVocabulary({ root: this.projectDirectory, maxTerms: 40 }) }
    } catch {
      return { terms: [] }
    }
  }
}
