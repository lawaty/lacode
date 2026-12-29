export interface ClipboardImageReader {
  readImage(): Promise<Buffer | null>
}
export interface RemoteClipboardImageReader {
  readImage(): Promise<Buffer | null>
}
