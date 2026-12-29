import type { Worker } from "../../worker-lifecycle/domain/worker.ts"
import { normalizePreferences } from "../domain/preferences.ts"
import type { DesktopNotificationPort, NotificationRuntime, NotificationWorkerPort, PreferenceRepository } from "./ports.ts"

export function createWorkerNotificationService(options: {
  workers: NotificationWorkerPort
  runtime: NotificationRuntime
  preferences?: PreferenceRepository
  desktopNotification?: DesktopNotificationPort
  soundEnabled?: () => boolean
  log?: (message: string, extra?: Record<string, unknown>) => Promise<void>
  now?: () => number
}) {
  const now = options.now ?? Date.now
  const inFlight = new Set<string>()
  async function preferences() {
    return normalizePreferences(await options.preferences?.read() ?? {})
  }
  async function notifyPending(parentSessionId: string): Promise<void> {
    if (inFlight.has(parentSessionId)) return
    inFlight.add(parentSessionId)
    try {
      const prefs = await preferences()
      if (!prefs.notifications) return
      // An idle event is only a hint; the session may have become busy again before delivery.
      if (await options.runtime.isBusy(parentSessionId)) return
      const terminal = (await options.workers.list()).filter(worker =>
        worker.targetId === parentSessionId && worker.handoff?.notifyOnCompletion &&
        worker.parentNotifiedAt === undefined &&
        (worker.status === "idle" || worker.status === "completed" || worker.status === "stopped" || worker.status === "failed"),
      )
      if (!terminal.length) return
      const parentText = await options.runtime.parentText(parentSessionId)
      const pending: Worker[] = []
      for (const worker of terminal) {
        const marker = "[lacode-notification:" + worker.id + "]"
        if (parentText.includes(marker)) { await options.workers.markNotified(worker.id); continue }
        if (worker.parentNotificationAttemptedAt !== undefined && now() - worker.parentNotificationAttemptedAt < 30_000) continue
        pending.push(worker)
      }
      if (!pending.length) return
      const parentWorker = await options.workers.findBySession(parentSessionId)
      if (parentWorker?.role === "delegated" &&
        (parentWorker.status === "stopped" || parentWorker.status === "completed" || parentWorker.status === "failed" || parentWorker.status === "unknown")) return
      if (parentWorker?.role === "delegated" && (parentWorker.status === "waiting" || parentWorker.status === "idle")) {
        try { await options.workers.resumeForChildResult(parentWorker.id) }
        catch (error) {
          await options.log?.("Parent worker is waiting for child output but capacity could not be restored", {
            workerId: parentWorker.id, error: error instanceof Error ? error.message : String(error),
          })
          return
        }
      }
      const sections: string[] = []
      for (const worker of pending) {
        await options.workers.markAttempt(worker.id)
        let output = ""
        if (prefs.includeWorkerOutput) {
          try { output = await options.runtime.workerOutput(worker.reference.sessionHandle, prefs.maxOutputCharacters) }
          catch (error) {
            await options.log?.("Worker output could not be loaded; delivering the terminal status without it", {
              workerId: worker.id, error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        sections.push([
          "[lacode-notification:" + worker.id + "]",
          "Delegated worker " + worker.status + ": " + worker.handoff!.description,
          "task_id: " + worker.reference.sessionHandle,
          "model: " + worker.actualModel,
          worker.terminalReason ? "reason: " + worker.terminalReason : "",
          output ? "worker output:\n" + output : "",
        ].filter(Boolean).join("\n"))
      }
      const first = pending[0]!
      await options.runtime.send({
        sessionId: parentSessionId,
        agent: first.handoff!.parentAgent,
        ...(first.handoff!.parentVariant ? { variant: first.handoff!.parentVariant } : {}),
        text: "LaCode delegated work update. Review the result and decide what to do next.\n\n" + sections.join("\n\n---\n\n"),
      })
      if (options.desktopNotification) {
        const failed = pending.some(worker => worker.status === "failed")
        try {
          const result = await options.desktopNotification.send({
            title: pending.length === 1 ? "LaCode worker finished" : "LaCode workers finished",
            message: pending.length === 1 ? first.handoff!.description : pending.length + " delegated tasks finished",
            urgency: failed ? "critical" : "normal",
            sound: options.soundEnabled?.() === false ? "none" : failed ? "error" : "done",
          })
          const delivered = typeof result === "boolean" ? result : result.delivered
          if (!delivered) await options.log?.("Remote desktop notification could not be delivered", { parentSessionId })
        } catch (error) {
          await options.log?.("Remote desktop notification failed without affecting worker-result delivery", {
            parentSessionId, error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      for (const worker of pending) await options.workers.markNotified(worker.id)
      await options.log?.("Delivered completed delegated work to its parent session", {
        parentSessionId, workerIds: pending.map(worker => worker.id),
      })
    } catch (error) {
      const parentWorker = await options.workers.findBySession(parentSessionId)
      if (parentWorker?.role === "delegated" &&
        (parentWorker.status === "running" || parentWorker.status === "starting" || parentWorker.status === "handed-off")) {
        try { await options.workers.waitForChild(parentWorker.id, "Parent result delivery is pending") }
        catch (waitError) {
          await options.log?.("Parent worker state could not be returned to waiting after notification failure", {
            workerId: parentWorker.id, error: waitError instanceof Error ? waitError.message : String(waitError),
          })
        }
      }
      await options.log?.("Unable to deliver delegated worker results to the parent session", {
        parentSessionId, error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      inFlight.delete(parentSessionId)
    }
  }
  async function notifyAllPending() {
    const workers = await options.workers.list()
    const parents = new Set(workers.filter(worker =>
      worker.handoff?.notifyOnCompletion && worker.parentNotifiedAt === undefined &&
      (worker.status === "idle" || worker.status === "completed" || worker.status === "stopped" || worker.status === "failed"),
    ).map(worker => worker.targetId))
    for (const parent of parents) await notifyPending(parent)
  }
  return { notifyPending, notifyAllPending }
}
