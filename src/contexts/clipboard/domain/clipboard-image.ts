export type ClipboardImage = {
  mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp"
  extension: "png" | "jpg" | "gif" | "webp"
  bytes: Buffer
}

export type ClipboardImageFailure = "empty" | "unsupported" | "too-large"

export function classifyClipboardImage(bytes: Buffer | null, maxBytes: number): ClipboardImage | ClipboardImageFailure {
  if (!bytes || bytes.length === 0) return "empty"
  if (bytes.length > maxBytes) return "too-large"
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: "image/png", extension: "png", bytes }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", extension: "jpg", bytes }
  }
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) {
    return { mime: "image/gif", extension: "gif", bytes }
  }
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    return { mime: "image/webp", extension: "webp", bytes }
  }
  return "unsupported"
}
