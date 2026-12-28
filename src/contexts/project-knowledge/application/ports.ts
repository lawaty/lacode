export type SourceReference = {
  exists: boolean
  sectionFound?: boolean
  modifiedAt?: number
  text?: string
}
export interface ProjectKnowledgeRepository {
  readMap(file: string): Promise<string | undefined>
  writeMap(file: string, content: string): Promise<void>
  resolveSource(pointer: string, section?: string): Promise<SourceReference>
  ensureVocabulary(): Promise<boolean>
}
export interface CartographerRuntime {
  update(input: {
    root: string
    mapDirectory: string
    changedFiles: string[]
    mode: "initialize" | "update" | "review"
  }): Promise<{ sessionId?: string; changed: boolean; summary?: string }>
}
