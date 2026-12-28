import { MAP_SPECS } from "../domain/map-contract.ts"
import { auditProjectKnowledge } from "./audit-project-knowledge.ts"
import { maintainProjectKnowledge } from "./maintain-project-knowledge.ts"
import type {
  CartographerDispatchPort,
  CartographerWorkerPort,
  ProjectChangePort,
  ProjectKnowledgeRepository,
} from "./ports.ts"

export function createCartographerScheduler(options: {
  repository: ProjectKnowledgeRepository
  changes: ProjectChangePort
  dispatcher: CartographerDispatchPort
  workers: CartographerWorkerPort
  enabled?: boolean
}) {
  const snapshots = new Map<string, { snapshot: Record<string, string>; processedFiles: string[] }>()
  let inFlight = false
  let manualSequence = 0

  async function run(parentSessionId: string, requestedMode?: "initialize" | "update" | "review", focus?: string, attemptKey?: string) {
    if (inFlight) return { kind: "skipped" as const, reason: "A Cartographer scheduling operation is already in progress." }
    if (snapshots.size > 0) return { kind: "skipped" as const, reason: "The previous Cartographer run is awaiting completion and audit." }
    inFlight = true
    try {
      if (await options.workers.hasActiveCartographer()) {
        return { kind: "skipped" as const, reason: "A Cartographer is already active for this project." }
      }
      const snapshot = await options.changes.capture()
      const allChangedFiles = await options.changes.changedFiles(40_000, snapshot)
      const changedFiles = allChangedFiles.slice(0, 250)
      const audit = await auditProjectKnowledge(options.repository)
      if (!requestedMode && !changedFiles.length && audit.ok) {
        return { kind: "skipped" as const, reason: "Project knowledge is current." }
      }
      const missingMaps = (await Promise.all([
        ...MAP_SPECS.map(spec => options.repository.readMap(spec.file)),
        options.repository.readMap("vocab.md"),
      ])).some(value => value === undefined)
      const mode = requestedMode ?? (missingMaps ? "initialize" : changedFiles.length ? "update" : "review")
      const findings = audit.issues.slice(0, 30).map(issue =>
        issue.file + (issue.line ? ":" + issue.line : "") + " [" + issue.kind + "] " + issue.message,
      )
      const result = await options.dispatcher.dispatch({
        parentSessionId, changedFiles, mode, findings,
        ...(focus ? { focus } : {}),
        ...(attemptKey ? { attemptKey } : {}),
      })
      if ((result.kind === "dispatched" || result.kind === "resumed") && result.taskId) {
        snapshots.set(result.taskId, { snapshot, processedFiles: changedFiles })
      }
      return result
    } finally {
      inFlight = false
    }
  }

  async function schedule(parentSessionId: string) {
    if (options.enabled === false) return { kind: "skipped" as const, reason: "Automatic Cartographer updates are disabled." }
    return run(parentSessionId)
  }

  async function manual(parentSessionId: string, mode: "initialize" | "update" | "review", focus?: string) {
    manualSequence++
    return run(parentSessionId, mode, focus, "manual-" + Date.now() + "-" + manualSequence)
  }

  async function complete(sessionId: string, status: string) {
    const terminal = status === "idle" || status === "completed" || status === "stopped" || status === "failed"
    try {
      const lifecycle = await maintainProjectKnowledge(options.repository)
      const audit = await auditProjectKnowledge(options.repository)
      const pending = snapshots.get(sessionId)
      if (audit.ok && pending && (status === "idle" || status === "completed")) {
        await options.changes.markSnapshot(pending.snapshot, pending.processedFiles)
      }
      return { lifecycle, audit }
    } finally {
      // Validation/persistence errors must not strand the in-memory single-writer lease.
      // Unacknowledged source changes remain visible to the next run.
      if (terminal) snapshots.delete(sessionId)
    }
  }

  return { schedule, manual, complete }
}
