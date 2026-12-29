import { chmod, mkdir, rename, rm } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as esbuild from "esbuild"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const entries = [
  { input: "src/index.ts", output: "dist/index.js" },
  { input: "src/tui.ts", output: "dist/tui.js" },
  { input: "src/contexts/remote-access/infrastructure/cli/clipboard-receiver.ts", output: "dist/lacode-remote-receiver.js" },
  { input: "src/contexts/voice-vocabulary/infrastructure/cli/voice-cli.ts", output: "dist/lacode-voice.js" },
]
const external = [
  "@opencode-ai/plugin",
  "@opencode-ai/sdk",
  "@picovoice/porcupine-node",
  "vosk",
  "zod",
  "node:*",
  "@opentui/solid",
  "@opentui/solid/*",
  "solid-js",
  "solid-js/*",
]

export async function build() {
  for (const entry of entries) {
    const output = resolve(root, entry.output)
    const staged = join(dirname(output), "." + basename(output) + ".tmp")
    await mkdir(dirname(output), { recursive: true })
    try {
      await esbuild.build({
        entryPoints: [resolve(root, entry.input)],
        outfile: staged,
        bundle: true,
        format: "esm",
        platform: "node",
        target: "node22",
        jsx: "automatic",
        jsxImportSource: "@opentui/solid",
        external,
        logLevel: "silent",
      })
      if (entry.output.startsWith("dist/lacode-")) await chmod(staged, 0o755)
      await rename(staged, output)
    } catch (error) {
      await rm(staged, { force: true })
      throw error
    }
  }
  return entries.map(entry => resolve(root, entry.output))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    for (const output of await build()) console.log("built " + output)
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  }
}
