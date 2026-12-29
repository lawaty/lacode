import type { RemoteEndpoint } from "../domain/remote-endpoint.ts"
import type { RemoteCommandTransport } from "./ports.ts"

export type RemoteClipboardResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: "unavailable" | "denied" | "empty" | "too-large" | "transport" }

export function parseRemoteClipboardResponse(stdout: string): RemoteClipboardResult {
  try {
    const text = stdout.trim()
    if (!text || /[\r\n]/.test(text)) return { ok: false, reason: "transport" }
    const value = JSON.parse(text) as Record<string, unknown>
    if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.ok !== "boolean") {
      return { ok: false, reason: "transport" }
    }
    if (value.ok === false) {
      if (value.error === "denied") return { ok: false, reason: "denied" }
      if (value.error === "too-large") return { ok: false, reason: "too-large" }
      if (value.error === "no-image") return { ok: false, reason: "empty" }
      return { ok: false, reason: "transport" }
    }
    if (typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size < 0 || typeof value.data !== "string") {
      return { ok: false, reason: "transport" }
    }
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.data)) {
      return { ok: false, reason: "transport" }
    }
    const bytes = Buffer.from(value.data, "base64")
    if (bytes.toString("base64") !== value.data || bytes.length !== value.size) return { ok: false, reason: "transport" }
    return { ok: true, bytes }
  } catch {
    return { ok: false, reason: "transport" }
  }
}

export async function fetchRemoteClipboard(input: {
  endpoint: RemoteEndpoint
  transport: RemoteCommandTransport
  maxBytes?: number
}): Promise<RemoteClipboardResult> {
  try {
    const result = await input.transport.execute(input.endpoint, "clipboard-image", {
      timeoutMs: input.endpoint.connectTimeoutMs + 8000,
      maxOutputBytes: Math.ceil(((input.maxBytes ?? 4 * 1024 * 1024) * 4) / 3) + 65536,
    })
    if (result.timedOut || !result.ok) return { ok: false, reason: "transport" }
    const parsed = parseRemoteClipboardResponse(result.stdout.toString("utf8"))
    if (parsed.ok && parsed.bytes.length > (input.maxBytes ?? 4 * 1024 * 1024)) return { ok: false, reason: "too-large" }
    return parsed
  } catch {
    return { ok: false, reason: "transport" }
  }
}
