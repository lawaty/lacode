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
export interface ProjectChangePort {
  capture(): Promise<Record<string, string>>
  changedFiles(limit?: number, captured?: Record<string, string>): Promise<string[]>
  markSnapshot(snapshot: Record<string, string>, processedFiles?: string[]): Promise<void>
}
export interface CartographerDispatchPort {
  dispatch(input: {
    parentSessionId: string
    changedFiles: string[]
    mode: "initialize" | "update" | "review"
    findings: string[]
    focus?: string
    attemptKey?: string
  }): Promise<{ kind: "dispatched" | "resumed" | "failed" | "unresolved"; taskId?: string; reason?: string }>
}
export interface CartographerWorkerPort {
  hasActiveCartographer(): Promise<boolean>
}
