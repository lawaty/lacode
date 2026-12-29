import { homedir } from "node:os"
import { join } from "node:path"
import { readFile } from "node:fs/promises"
import { readFileSync } from "node:fs"

export function parseRemoteEnvironment(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const match = line.match(/^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/)
    if (!match) continue
    let value = match[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    } else {
      value = value.replace(/\s+#.*$/, "").trim()
    }
    result[match[1]] = value
  }
  return result
}

export async function loadRemoteEnvironment(input: { home?: string; configHome?: string; read?: (path: string) => Promise<string> } = {}): Promise<Record<string, string>> {
  const path = join(input.configHome ?? join(input.home ?? homedir(), ".config"), "opencode", "remote.env")
  try {
    return parseRemoteEnvironment(await (input.read ?? (file => readFile(file, "utf8")))(path))
  } catch {
    return {}
  }
}

export function loadRemoteEnvironmentSync(input: { home?: string; configHome?: string; read?: (path: string) => string } = {}): Record<string, string> {
  const path = join(input.configHome ?? join(input.home ?? homedir(), ".config"), "opencode", "remote.env")
  try {
    return parseRemoteEnvironment((input.read ?? (file => readFileSync(file, "utf8")))(path))
  } catch {
    return {}
  }
}
