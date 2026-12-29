#!/usr/bin/env node
import { homedir } from "node:os"
import { join } from "node:path"
import { readFile } from "node:fs/promises"
import { parseRemoteEnvironment } from "../remote-environment.ts"
import { serveRemoteClipboardRequest } from "../../application/serve-remote-clipboard.ts"
import { SystemClipboardImageReader } from "../../../clipboard/infrastructure/system-clipboard-image-reader.ts"

async function main() {
  if (process.env.SSH_ORIGINAL_COMMAND !== "clipboard-image") {
    process.stderr.write("unsupported remote command\n")
    process.exitCode = 2
    return
  }
  const path = join(process.env.HOME || homedir(), ".config", "opencode", "receive.env")
  let settings: Record<string, string> = {}
  try {
    settings = parseRemoteEnvironment(await readFile(path, "utf8"))
  } catch {
    settings = {}
  }
  const response = await serveRemoteClipboardRequest({
    reader: new SystemClipboardImageReader(),
    settings,
  })
  process.stdout.write(JSON.stringify(response) + "\n")
}

void main().catch(() => {
  process.stdout.write(JSON.stringify({ ok: false, error: "no-image" }) + "\n")
})
