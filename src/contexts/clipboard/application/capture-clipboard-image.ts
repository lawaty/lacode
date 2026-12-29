import { classifyClipboardImage, type ClipboardImage } from "../domain/clipboard-image.ts"
import type { ClipboardImageReader, RemoteClipboardImageReader } from "./ports.ts"

export type CaptureClipboardResult =
  | { ok: true; image: ClipboardImage; source: "local" | "remote" }
  | { ok: false; reason: "empty" | "unsupported" | "too-large" | "remote-unavailable" }

export async function captureClipboardImage(input: {
  local: ClipboardImageReader
  remote?: RemoteClipboardImageReader
  isRemote?: boolean
  remoteEnabled?: boolean
  maxBytes?: number
}): Promise<CaptureClipboardResult> {
  const maxBytes = input.maxBytes ?? 4 * 1024 * 1024
  let bytes: Buffer | null
  let source: "local" | "remote" = "local"
  if (input.isRemote) {
    if (!input.remote || input.remoteEnabled === false) return { ok: false, reason: "remote-unavailable" }
    try {
      bytes = await input.remote.readImage()
      source = "remote"
    } catch {
      return { ok: false, reason: "remote-unavailable" }
    }
  } else {
    try {
      bytes = await input.local.readImage()
    } catch {
      return { ok: false, reason: "empty" }
    }
  }
  const result = classifyClipboardImage(bytes, maxBytes)
  return typeof result === "string"
    ? { ok: false, reason: result }
    : { ok: true, image: result, source }
}
