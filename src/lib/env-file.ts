/**
 * Minimal `.env`-style file reader.
 *
 * Parses lines of the form `KEY=value`, stripping a leading `export `,
 * trimming whitespace, skipping blank lines and `#` comments, and
 * stripping surrounding single/double quotes from values. A missing or
 * unreadable file yields an empty map; this never throws.
 */

import { readFileSync } from "node:fs"

/**
 * Read and parse the env-style file at `path`.
 *
 * Missing or unreadable files resolve to an empty object, and lines
 * without a `=` (or with an empty key) are ignored.
 */
export function readEnvFile(path: string): Record<string, string> {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return {}
  }
  const values: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const body = line.startsWith("export ") ? line.slice("export ".length).trim() : line
    const eq = body.indexOf("=")
    if (eq <= 0) continue
    const key = body.slice(0, eq).trim()
    let value = body.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (key) values[key] = value
  }
  return values
}
