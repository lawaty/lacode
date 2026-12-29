import { classifyClipboardImage } from "../../clipboard/domain/clipboard-image.ts"
import type { ClipboardImageReader } from "../../clipboard/application/ports.ts"

export type RemoteClipboardResponse =
  | { ok: true; size: number; data: string }
  | { ok: false; error: "no-image" | "too-large" | "denied" }

export async function serveRemoteClipboardRequest(input: {
  reader: ClipboardImageReader
  settings: Record<string, string>
}): Promise<RemoteClipboardResponse> {
  if (input.settings.LACODE_RECEIVE_CLIPBOARD !== "1") return { ok: false, error: "denied" }
  const parsedMax = Number(input.settings.LACODE_IMAGE_MAX_BYTES)
  const maxBytes = Math.min(Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 4 * 1024 * 1024, 4 * 1024 * 1024)
  try {
    const bytes = await input.reader.readImage()
    if (!bytes?.length) return { ok: false, error: "no-image" }
    if (bytes.length > maxBytes) return { ok: false, error: "too-large" }
    const image = classifyClipboardImage(bytes, maxBytes)
    if (typeof image === "string") return { ok: false, error: "no-image" }
    return { ok: true, size: bytes.length, data: bytes.toString("base64") }
  } catch {
    return { ok: false, error: "no-image" }
  }
}
