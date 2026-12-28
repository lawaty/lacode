import { access, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { extname, join, resolve } from "node:path"
import { parseSlots, parseTextSlots, type SlotFile } from "../domain/slot.ts"

export type ModelSlotSource = {
  slots: SlotFile["slots"]
  problems: string[]
  origin: string
  paidReserve?: unknown
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}

async function readSource(path: string): Promise<SlotFile> {
  const content = await readFile(path, "utf8")
  if (extname(path).toLowerCase() === ".txt") return parseTextSlots(content, path)
  return parseSlots(JSON.parse(content), path)
}

export async function resolveModelSlots(options: {
  models?: unknown
  modelsFile?: string
  configDirectory?: string
} = {}): Promise<ModelSlotSource> {
  if (options.models !== undefined) {
    const parsed = parseSlots(options.models, "plugin options")
    const paidReserve = options.models && typeof options.models === "object"
      ? (options.models as Record<string, unknown>).paidReserve
      : undefined
    return { ...parsed, origin: "plugin options", paidReserve }
  }
  if (options.modelsFile) {
    const path = resolve(options.modelsFile)
    const parsed = await readSource(path)
    return { ...parsed, origin: path }
  }

  const directory = options.configDirectory ?? join(homedir(), ".config", "lacode")
  const problems: string[] = []
  const textFile = join(directory, "pool.txt")
  if (await exists(textFile)) {
    try {
      const parsed = await readSource(textFile)
      if (parsed.slots.length) return { ...parsed, origin: textFile }
      problems.push(...parsed.problems)
    } catch (error) {
      problems.push(textFile + ": " + (error instanceof Error ? error.message : String(error)))
    }
  }

  const jsonFile = join(directory, "pool.json")
  if (await exists(jsonFile)) {
    try {
      const parsed = await readSource(jsonFile)
      const raw = JSON.parse(await readFile(jsonFile, "utf8")) as Record<string, unknown>
      if (parsed.slots.length) return { ...parsed, origin: jsonFile, paidReserve: raw.paidReserve }
      problems.push(...parsed.problems)
    } catch (error) {
      problems.push(jsonFile + ": " + (error instanceof Error ? error.message : String(error)))
    }
  }

  return {
    slots: [],
    problems: [
      ...problems,
      "No usable model pool was found. Add " + textFile + " or " + jsonFile + "; model dispatch remains disabled until then.",
    ],
    origin: "not configured",
  }
}
