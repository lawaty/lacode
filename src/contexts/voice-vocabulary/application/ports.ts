export interface VoiceTranscriber {
  transcribe(audio: Uint8Array, options?: { language?: string; prompt?: string }): Promise<string>
}
export interface ProjectVocabularyReader {
  read(): Promise<{ terms: string[] }>
}
export interface TranscriptRewriter {
  rewrite(text: string, vocabulary: readonly string[]): Promise<string>
}
