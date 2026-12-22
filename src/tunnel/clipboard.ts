/**
 * Remote-clipboard wire protocol.
 *
 * `parseClipboardResponse` and `encodeClipboardResponse` are pure helpers.
 * `serveClipboardRequest` is the desktop-side handler for the
 * `clipboard-image` verb: it reads the desktop knob file, gates on
 * `LACODE_RECEIVE_CLIPBOARD=1`, reads the clipboard image through an
 * injected seam, and encodes the outcome. Both directions never throw;
 * anything unexpected on the serve side resolves to `no-image`, and
 * anything malformed on the parse side resolves to a transport failure,
 * so a caller can treat every non-ok outcome the same way without a
 * try/catch.
 */

import { homedir } from "node:os"
import { join } from "node:path"
import { readClipboardImage } from "../lib/clipboard.ts"
import { readEnvFile as readEnvFileDefault } from "../lib/env-file.ts"
import { report, reportDebug, reportError } from "../lib/reporter.ts"

/** The verb a remote host is asked to answer with a clipboard image. */
export const CLIPBOARD_REQUEST_VERB = "clipboard-image"

export type ClipboardResponse =
  | { ok: true; size: number; data: string }
  | { ok: false; error: "no-image" | "too-large" | "denied"; size?: number; max?: number }

export type ClipboardFetchResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; code: string; detail?: string }

const ERRORS: ReadonlySet<string> = new Set(["no-image", "too-large", "denied"])

// Canonical base64: alphabet only, correct padding, length a multiple of 4.
// Buffer.from(..., "base64") silently ignores invalid characters, so the
// shape is checked first and the decode is checked against a re-encode.
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const transport = (detail: string): ClipboardFetchResult => ({ ok: false, code: "transport", detail })

/** Default ceiling for a clipboard image served to a remote host: 4 MiB. */
const DEFAULT_IMAGE_MAX_BYTES = 4 * 1024 * 1024

export type ServeClipboardDeps = {
  readClipboard?: () => Promise<Buffer | null>
  readEnvFile?: (path: string) => Record<string, string>
  env?: NodeJS.ProcessEnv
}

/**
 * Desktop-side handler for the `clipboard-image` verb.
 *
 * Reads the desktop knob file `~/.config/opencode/receive.env` (through
 * the injected `readEnvFile` seam) and only serves an image when
 * `LACODE_RECEIVE_CLIPBOARD` is exactly `"1"`; anything else is denied
 * without touching the clipboard. When enabled, the clipboard seam is
 * consulted: null or empty is `no-image`, oversize is `too-large` (with
 * the actual size and the effective max), and otherwise the bytes go
 * back base64-encoded. The max comes from `LACODE_IMAGE_MAX_BYTES` in
 * the knob file when it parses to a positive finite number, else the
 * 4 MiB default. Never throws: any unexpected failure is `no-image`.
 */
export async function serveClipboardRequest(deps: ServeClipboardDeps = {}): Promise<ClipboardResponse> {
  try {
    const readClipboard = deps.readClipboard ?? readClipboardImage
    const readEnvFile = deps.readEnvFile ?? readEnvFileDefault
    const env = deps.env ?? process.env

    const knob = readEnvFile(join(env.HOME || homedir(), ".config", "opencode", "receive.env"))
    if (knob.LACODE_RECEIVE_CLIPBOARD !== "1") {
      reportDebug("tunnel.clipboard.serve", "desktop denied the clipboard request (LACODE_RECEIVE_CLIPBOARD is not 1)")
      return { ok: false, error: "denied" }
    }

    const bytes = await readClipboard()
    if (!bytes || bytes.length === 0) {
      reportDebug("tunnel.clipboard.serve", "no image on the desktop clipboard")
      return { ok: false, error: "no-image" }
    }

    const parsedMax = Number(knob.LACODE_IMAGE_MAX_BYTES)
    const max = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : DEFAULT_IMAGE_MAX_BYTES
    if (bytes.length > max) {
      report("tunnel.clipboard.serve", `clipboard image too large for the remote cap: ${bytes.length} > ${max}`, {
        level: "warn",
        detail: { size: bytes.length, max },
      })
      return { ok: false, error: "too-large", size: bytes.length, max }
    }

    return { ok: true, size: bytes.length, data: bytes.toString("base64") }
  } catch (error) {
    reportError("tunnel.clipboard.serve", error, { detail: { verb: CLIPBOARD_REQUEST_VERB } })
    return { ok: false, error: "no-image" }
  }
}

/** Encode a response as single-line JSON (no trailing newline). */
export function encodeClipboardResponse(response: ClipboardResponse): string {
  return JSON.stringify(response)
}

/**
 * Parse one clipboard response from remote stdout.
 *
 * Strict: the trimmed input must be exactly one JSON object on one line.
 * On `ok: true`, `data` must be valid base64 whose decoded length equals
 * `size`. On `ok: false`, `error` must be one of `no-image`, `too-large`
 * or `denied` (and maps through as that code). Anything malformed, empty,
 * multi-line, truncated or size-mismatched is a transport failure.
 * Never throws.
 */
export function parseClipboardResponse(stdout: string): ClipboardFetchResult {
  try {
    if (typeof stdout !== "string") return transport("clipboard response is not a string")
    const text = stdout.trim()
    if (!text) return transport("empty clipboard response")
    if (text.includes("\n") || text.includes("\r")) return transport("clipboard response spans multiple lines")

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      return transport(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    // JSON.parse accepts trailing garbage only via a syntax error, so a
    // parsed value here is exactly one JSON value; it must be an object.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return transport("clipboard response is not a JSON object")
    }
    const obj = parsed as Record<string, unknown>
    if (typeof obj.ok !== "boolean") return transport("clipboard response `ok` must be a boolean")

    if (obj.ok) {
      const { size, data } = obj
      if (typeof size !== "number" || !Number.isInteger(size) || size < 0) {
        return transport("clipboard response `size` must be a non-negative integer")
      }
      if (typeof data !== "string") return transport("clipboard response `data` must be a string")
      if (!BASE64_RE.test(data)) return transport("clipboard response `data` is not valid base64")
      const bytes = Buffer.from(data, "base64")
      // Re-encoding catches non-canonical input the regex alone would pass
      // (e.g. stray padding bits) and confirms the decode round-trips.
      if (bytes.toString("base64") !== data) return transport("clipboard response `data` is not canonical base64")
      if (bytes.length !== size) {
        return transport(`clipboard size mismatch: declared ${size}, decoded ${bytes.length}`)
      }
      return { ok: true, bytes }
    }

    const { error } = obj
    if (typeof error !== "string" || !ERRORS.has(error)) {
      return transport("clipboard response `error` is missing or unknown")
    }
    return { ok: false, code: error }
  } catch (error) {
    return transport(`unexpected parse failure: ${error instanceof Error ? error.message : String(error)}`)
  }
}
