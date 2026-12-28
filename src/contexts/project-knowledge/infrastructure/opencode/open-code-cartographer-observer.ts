import type { Event } from "@opencode-ai/sdk"
import type { WorkerRepository } from "../../../worker-lifecycle/application/ports.ts"
import type { createCartographerScheduler } from "../../application/create-cartographer-scheduler.ts"

type Scheduler = ReturnType<typeof createCartographerScheduler>

export class OpenCodeCartographerObserver {
  constructor(
    private workers: WorkerRepository,
    private scheduler: Scheduler,
    private agentName: string,
    private agentReady: () => boolean,
    private log: (message: string, extra?: Record<string, unknown>) => Promise<void>,
  ) {}

  private async complete(sessionId: string) {
    const worker = await this.workers.findBySession(sessionId)
    if (worker?.role !== "delegated" || worker.agent !== this.agentName) return
    if (worker.status !== "idle" && worker.status !== "completed" && worker.status !== "stopped" && worker.status !== "failed") return
    const { lifecycle, audit } = await this.scheduler.complete(sessionId, worker.status)
    await this.log("Cartographer map validation completed", {
      sessionId,
      workerStatus: worker.status,
      removedProvisionalLines: lifecycle.removed.reduce((sum, item) => sum + item.lines, 0),
      issues: audit.issues.length,
      ok: audit.ok,
      ...(audit.issues.length ? {
        findings: audit.issues.slice(0, 20).map(issue =>
          issue.file + (issue.line ? ":" + issue.line : "") + " [" + issue.kind + "] " + issue.message,
        ),
      } : {}),
    })
  }

  async onEvent(event: Event): Promise<void> {
    if (event.type === "session.idle") {
      const sessionId = event.properties.sessionID
      const worker = await this.workers.findBySession(sessionId)
      if (worker?.role === "root" && this.agentReady()) {
        void this.scheduler.schedule(sessionId).then(result => {
          if (result.kind !== "skipped") {
            return this.log("Cartographer scheduling result", {
              kind: result.kind,
              ...("taskId" in result && result.taskId ? { taskId: result.taskId } : {}),
              ...("reason" in result && result.reason ? { reason: result.reason } : {}),
            })
          }
        }).catch(error => this.log("Cartographer scheduling failed", {
          error: error instanceof Error ? error.message : String(error),
        }))
      }
      await this.complete(sessionId)
      return
    }
    if (event.type === "session.error" && event.properties.sessionID) {
      await this.complete(event.properties.sessionID)
      return
    }
    if (event.type === "session.deleted") {
      await this.complete(event.properties.info.id)
    }
  }
}
