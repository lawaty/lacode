import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import type { RenderFile } from "./types.ts"

export const RENDER_MARKER_PREFIX = "<!-- lacode:render"

export type PlannedWrite = {
  path: string
  absPath: string
  content: string
  action: "write" | "skip-current" | "refuse-unmarked"
}

export type WritePlan = { files: PlannedWrite[] }

function isMarked(content: string): boolean {
  return content.includes(RENDER_MARKER_PREFIX)
}

export function planWrites(files: RenderFile[], baseDir: string): WritePlan {
  const planned: PlannedWrite[] = files.map((file) => {
    const absPath = resolve(baseDir, file.path)
    let action: PlannedWrite["action"]
    if (!existsSync(absPath)) {
      action = "write"
    } else {
      const existing = readFileSync(absPath, "utf8")
      if (!isMarked(existing)) {
        action = "refuse-unmarked"
      } else if (existing === file.content) {
        action = "skip-current"
      } else {
        action = "write"
      }
    }
    return { path: file.path, absPath, content: file.content, action }
  })
  return { files: planned }
}

export function applyPlan(
  plan: WritePlan,
  opts?: { force?: boolean },
): { written: string[]; skipped: string[]; refused: string[] } {
  const force = opts?.force ?? false
  const written: string[] = []
  const skipped: string[] = []
  const refused: string[] = []

  for (const file of plan.files) {
    if (file.action === "skip-current") {
      skipped.push(file.path)
      continue
    }
    if (file.action === "refuse-unmarked" && !force) {
      refused.push(file.path)
      continue
    }
    mkdirSync(dirname(file.absPath), { recursive: true })
    writeFileSync(file.absPath, file.content)
    written.push(file.path)
  }

  return { written, skipped, refused }
}

export function checkPlan(
  plan: WritePlan,
): { path: string; status: "current" | "drift" | "missing" | "unmarked-conflict" }[] {
  return plan.files.map((file) => {
    let status: "current" | "drift" | "missing" | "unmarked-conflict"
    if (!existsSync(file.absPath)) {
      status = "missing"
    } else {
      const existing = readFileSync(file.absPath, "utf8")
      if (!isMarked(existing)) {
        status = "unmarked-conflict"
      } else if (existing === file.content) {
        status = "current"
      } else {
        status = "drift"
      }
    }
    return { path: file.path, status }
  })
}

export function hasPointerLine(file: string, line: string): boolean {
  if (!existsSync(file)) return false
  const existing = readFileSync(file, "utf8")
  const lines = existing.split("\n")
  for (const raw of lines) {
    const trimmed = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    if (trimmed === line) return true
  }
  return false
}

export function appendPointer(file: string, line: string): { changed: boolean } {
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, line + "\n")
    return { changed: true }
  }

  if (hasPointerLine(file, line)) {
    return { changed: false }
  }

  const existing = readFileSync(file, "utf8")
  writeFileSync(file, existing + line + "\n")
  return { changed: true }
}
