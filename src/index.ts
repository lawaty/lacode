import type { Plugin } from "@opencode-ai/plugin"
import { FileWorkerRepository } from "./contexts/worker-lifecycle/infrastructure/file-worker-repository.ts"
import { OpenCodeWorkerRuntime } from "./contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-runtime.ts"
import { OpenCodeWorkerObserver } from "./contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-observer.ts"
import { createWorkerLifecycle } from "./contexts/worker-lifecycle/application/create-worker-lifecycle.ts"
import { createRunWorkerWatchdog } from "./contexts/worker-lifecycle/application/run-watchdog.ts"
import { DEFAULT_WATCHDOG_POLICY } from "./contexts/worker-lifecycle/domain/watchdog.ts"
import { FileModelCapacityRepository } from "./contexts/model-capacity/infrastructure/file-model-capacity-repository.ts"
import { resolveModelSlots } from "./contexts/model-capacity/infrastructure/resolve-model-slots.ts"
import { loadOpenCodeModelAvailability } from "./contexts/model-capacity/infrastructure/opencode/open-code-model-availability.ts"
import { watchModelSlots } from "./contexts/model-capacity/infrastructure/watch-model-slots.ts"
import { createModelCapacity } from "./contexts/model-capacity/application/create-model-capacity.ts"
import { assistantUsage } from "./contexts/model-capacity/domain/paid-reserve.ts"
import { FileDispatchRepository } from "./contexts/dispatch/infrastructure/file-dispatch-repository.ts"
import { OpenCodeDispatchRuntime } from "./contexts/dispatch/infrastructure/opencode/open-code-dispatch-runtime.ts"
import { createLaCodeDispatchTool } from "./contexts/dispatch/infrastructure/opencode/lacode-dispatch-tool.ts"
import { createDispatchCoordinator } from "./contexts/dispatch/application/create-dispatch-coordinator.ts"
import { createWorkerNotificationService } from "./contexts/session-experience/application/create-worker-notification-service.ts"
import { OpenCodeNotificationRuntime } from "./contexts/session-experience/infrastructure/opencode/open-code-notification-runtime.ts"
import { createWorkerControlTool } from "./contexts/session-experience/infrastructure/opencode/worker-control-tool.ts"
import { createWorkerStatusTool } from "./contexts/session-experience/infrastructure/opencode/worker-status-tool.ts"
import { CARTOGRAPHER_PROMPT } from "./contexts/project-knowledge/infrastructure/opencode/cartographer-prompt.ts"
import { ProjectChangeTracker, type ProjectSnapshot } from "./contexts/project-knowledge/infrastructure/project-change-tracker.ts"
import { createLaCodeContextTool } from "./contexts/project-knowledge/infrastructure/opencode/lacode-context-tool.ts"
import { FileProjectKnowledgeRepository } from "./contexts/project-knowledge/infrastructure/file-project-knowledge-repository.ts"
import { maintainProjectKnowledge } from "./contexts/project-knowledge/application/maintain-project-knowledge.ts"
import { auditProjectKnowledge } from "./contexts/project-knowledge/application/audit-project-knowledge.ts"

const LaCode: Plugin = async ({ client, directory, worktree }, pluginOptions = {}) => {
  const settings = pluginOptions as {
    models?: unknown
    modelsFile?: string
    paidReserve?: unknown
    watchdog?: Partial<typeof DEFAULT_WATCHDOG_POLICY>
    cartographer?: { enabled?: boolean }
    sessionExperience?: { notifications?: boolean; includeWorkerOutput?: boolean; maxOutputCharacters?: number }
  }
  const paths = await client.path.get({ query: { directory } })
  if (paths.error) throw paths.error

  const log = async (message: string, extra?: Record<string, unknown>) => {
    await client.app.log({
      directory,
      service: "lacode",
      level: "info",
      message,
      extra,
    }).catch(() => undefined)
  }

  const knowledgeRepository = new FileProjectKnowledgeRepository(directory)
  await knowledgeRepository.ensureVocabulary()
  const workerRepository = new FileWorkerRepository(paths.data.state, worktree || directory)
  const capacityRepository = new FileModelCapacityRepository(paths.data.state)
  let modelSource
  try {
    modelSource = await resolveModelSlots({ models: settings.models, modelsFile: settings.modelsFile })
    for (const problem of modelSource.problems) await log("Model capacity configuration: " + problem)
  } catch (error) {
    modelSource = { slots: [], problems: [], origin: "configuration error", paidReserve: undefined }
    await log("Unable to load model pool configuration; existing persisted slots are retained.", {
      error: error instanceof Error ? error.message : String(error),
    })
  }

  const modelCapacity = await createModelCapacity({
    repository: capacityRepository,
    availability: async () => {
      const capacityState = await capacityRepository.load()
      return loadOpenCodeModelAvailability(client, directory, capacityState.slots)
    },
    paidReserve: settings.paidReserve ?? modelSource.paidReserve,
  })
  if (modelSource.slots.length) {
    try {
      await modelCapacity.replaceSlots(modelSource.slots)
      await log(`Loaded ${modelSource.slots.length} model slot(s) from ${modelSource.origin}`)
    } catch (error) {
      await log("Model pool changed while capacity claims are active; retaining the persisted slot table until claims drain.", {
        origin: modelSource.origin,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  } else {
    const saved = await modelCapacity.snapshot()
    if (!saved.slots.length) await log("No model slots are configured; dispatch remains unavailable until a pool is configured.")
  }

  const modelWatcher = watchModelSlots({
    models: settings.models,
    modelsFile: settings.modelsFile,
    apply: async source => {
      await modelCapacity.replaceSlots(source.slots)
      await modelCapacity.updatePaidReserve(settings.paidReserve ?? source.paidReserve)
      await log("Reloaded model pool configuration", { origin: source.origin, slots: source.slots.length })
    },
    onError: error => log("Model pool reload deferred or rejected", {
      error: error instanceof Error ? error.message : String(error),
    }),
  })

  const runtime = new OpenCodeWorkerRuntime(client, directory)
  const lifecycle = await createWorkerLifecycle({
    workers: workerRepository,
    runtime,
    capacityHeartbeat: (claimId, timestamp) => modelCapacity.heartbeat(claimId, timestamp),
    capacityRelease: async (claimId, worker) => {
      let usage
      if (worker) {
        try {
          const messages = await client.session.messages({
            path: { id: worker.reference.sessionHandle },
            query: { directory },
          })
          if (!messages.error) usage = assistantUsage(messages.data ?? [])
        } catch {
          // releaseWithUsage applies the conservative per-slot charge when usage is unavailable.
        }
      }
      return (await modelCapacity.releaseWithUsage(claimId, usage)).released
    },
    capacityReacquire: worker => {
      if (!worker.capacityClaimId || worker.capacitySlotIndex === undefined) return Promise.resolve(true)
      return modelCapacity.claim({
        id: worker.capacityClaimId,
        slotIndex: worker.capacitySlotIndex,
        ownerSession: worker.targetId,
        workerSession: worker.reference.sessionHandle,
      }).then(result => result.acquired)
    },
    capacityRestore: worker => {
      if (!worker.capacityClaimId || worker.capacitySlotIndex === undefined) return Promise.resolve(true)
      return modelCapacity.restoreClaim({
        id: worker.capacityClaimId,
        slotIndex: worker.capacitySlotIndex,
        ownerSession: worker.targetId,
        workerSession: worker.reference.sessionHandle,
      }).then(result => result.acquired)
    },
  })
  const dispatchRepository = new FileDispatchRepository(paths.data.state, worktree || directory)
  const dispatchRuntime = new OpenCodeDispatchRuntime(client, directory)
  const dispatchCoordinator = await createDispatchCoordinator({
    repository: dispatchRepository,
    capacity: modelCapacity,
    workers: lifecycle,
    runtime: dispatchRuntime,
  })
  const dispatchTool = createLaCodeDispatchTool(dispatchCoordinator, client, directory)
  let cartographerAgentReady = false
  const contextTool = createLaCodeContextTool(dispatchCoordinator, client, directory, () => cartographerAgentReady)
  const workerControlTool = createWorkerControlTool(lifecycle, dispatchCoordinator, client, directory)
  const workerStatusTool = createWorkerStatusTool(workerRepository)
  const cartographerAgentName = "lacode-context"
  const notifications = createWorkerNotificationService({
    workers: {
      list: () => workerRepository.list(),
      findBySession: sessionId => workerRepository.findBySession(sessionId),
      markAttempt: workerId => lifecycle.markParentNotificationAttempt(workerId).then(() => undefined),
      markNotified: workerId => lifecycle.markParentNotified(workerId).then(() => undefined),
      resumeForChildResult: workerId => lifecycle.resumeForChildResult(workerId).then(() => undefined),
      waitForChild: (workerId, reason) => lifecycle.waitForChild(workerId, reason).then(() => undefined),
    },
    runtime: new OpenCodeNotificationRuntime(client, directory),
    preferences: { read: async () => settings.sessionExperience ?? {}, write: async () => {} },
    log,
  })
  const observer = new OpenCodeWorkerObserver(
    client, directory, workerRepository, lifecycle, log,
    model => modelCapacity.authoritativeSuccess(model).then(() => undefined),
    notifications,
  )
  const watchdogPolicy = { ...DEFAULT_WATCHDOG_POLICY, ...settings.watchdog }
  const watchdog = createRunWorkerWatchdog({
    workers: workerRepository,
    lifecycle,
    policy: watchdogPolicy,
    onStop: async (message, extra) => {
      await log(message, extra)
      const workerId = typeof extra?.workerId === "string" ? extra.workerId : undefined
      if (workerId) {
        const worker = await workerRepository.find(workerId)
        if (worker) await observer.notifyPending(worker.targetId)
      }
    },
  })

  try {
    await observer.hydrate()
    await watchdog()
    await observer.notifyAllPending()
    await log("Worker lifecycle observer and watchdog initialized")
  } catch (error) {
    await log("Worker lifecycle recovery failed; event observation remains active", {
      error: error instanceof Error ? error.message : String(error),
    })
  }

  const projectChanges = new ProjectChangeTracker(directory, paths.data.state)
  const cartographerEnabled = settings.cartographer?.enabled !== false
  let cartographerInFlight = false
  const cartographerSnapshots = new Map<string, ProjectSnapshot>()
  const scheduleCartographer = async (sessionId: string) => {
    if (!cartographerEnabled || !cartographerAgentReady || cartographerInFlight) return
    cartographerInFlight = true
    try {
      const existingCartographer = (await workerRepository.list()).find(worker =>
        worker.agent === cartographerAgentName &&
        (worker.status === "starting" || worker.status === "running" || worker.status === "handed-off" || worker.status === "waiting" || worker.status === "unknown"),
      )
      if (existingCartographer) return
      const projectSnapshot = await projectChanges.capture()
      const changedFiles = await projectChanges.changedFiles(250, projectSnapshot)
      const currentAudit = await auditProjectKnowledge(knowledgeRepository)
      if (!changedFiles.length && currentAudit.ok) return
      const missingMaps = (await Promise.all(["architecture.md", "contexts.md", "conventions.md", "workflows.md", "decisions.md", "vocab.md"].map(file => knowledgeRepository.readMap(file)))).some(value => value === undefined)
      const mode = missingMaps ? "initialize" : changedFiles.length ? "update" : "review"
      const session = await client.session.get({ path: { id: sessionId }, query: { directory } })
      if (session.error || !session.data) return
      const messages = await client.session.messages({ path: { id: sessionId }, query: { directory } })
      if (messages.error) return
      const parentMessage = [...(messages.data ?? [])].reverse().find(message => message.info.role === "assistant")
      if (!parentMessage) return
      const agent = cartographerAgentName
      const requestId = "cartographer:" + sessionId + ":" + parentMessage.info.id
      const result = await dispatchCoordinator.dispatch({
        id: requestId,
        parentSessionId: sessionId,
        parentMessageId: parentMessage.info.id,
        parentAgent: parentMessage.info.agent,
        ...(session.data.permission ? { parentPermission: session.data.permission } : {}),
        ...(parentMessage.info.variant ? { parentVariant: parentMessage.info.variant } : {}),
        description: "Refresh the project context map",
        prompt: [
          "Maintain the six-file project navigation map under .lacode/context/ using the Cartographer instructions.",
          "Mode: " + mode,
          ...(currentAudit.issues.length ? ["Current map findings:", ...currentAudit.issues.slice(0, 30).map(issue => "- " + issue.file + (issue.line ? ":" + issue.line : "") + " [" + issue.kind + "] " + issue.message)] : []),
          "Files changed since the last successful map run:",
          ...changedFiles.map(file => "- " + file),
          "Inspect only relevant files and immediate neighbors. Do not modify source or project documentation.",
          "If no material architectural or workflow knowledge changed, leave the map untouched.",
        ].join("\\n"),
        subagentType: agent,
        background: true,
      })
      if (result.kind === "dispatched" || result.kind === "resumed") {
        cartographerSnapshots.set(result.receipt.taskId, projectSnapshot)
        await log("Scheduled Cartographer update", { sessionId: result.receipt.taskId, changedFiles: changedFiles.length })
      } else {
        await log("Cartographer update was not scheduled", {
          parentSessionId: sessionId,
          reason: result.kind === "failed" ? result.reason : result.reason,
        })
      }
    } catch (error) {
      await log("Cartographer scheduling failed", { error: error instanceof Error ? error.message : String(error) })
    } finally {
      cartographerInFlight = false
    }
  }

  const watchdogTimer = setInterval(() => {
    void watchdog().then(() => observer.notifyAllPending()).catch(error => log("Worker watchdog sweep failed", {
      error: error instanceof Error ? error.message : String(error),
    }))
  }, watchdogPolicy.intervalMs)
  watchdogTimer.unref?.()

  return {
    config: async config => {
      const mutable = config as unknown as { agent?: Record<string, unknown> }
      mutable.agent ??= {}
      if (mutable.agent[cartographerAgentName]) {
        await log("Cartographer agent name is already defined by the project; preserving that definition and disabling LaCode Cartographer automation.", {
          agent: cartographerAgentName,
        })
        return
      }
      mutable.agent[cartographerAgentName] = {
          description: "LaCode Cartographer. Maintains the project's concise, validated .lacode/context navigation map.",
          mode: "subagent",
          temperature: 0.1,
          prompt: CARTOGRAPHER_PROMPT,
          permission: {
            read: { "*": "allow", ".env*": "deny", "*/.env*": "deny", "**/.env*": "deny", "**/*.pem": "deny", "**/*.key": "deny" },
            glob: "allow", grep: { "*": "allow", ".env*": "deny", "*/.env*": "deny", "**/.env*": "deny", "**/*.pem": "deny", "**/*.key": "deny" }, list: "allow",
            edit: { "*": "deny", ".lacode/context/**": "allow", "*/.lacode/context/**": "allow" },
            bash: {
              "*": "deny", "pwd": "allow", "ls *": "allow", "find *": "allow",
              "wc *": "allow", "stat *": "allow", "git status*": "allow",
              "git log*": "allow", "git ls-files*": "allow",
            },
            task: { "*": "deny" },
            question: "deny",
            external_directory: { "*": "deny" },
          },
        }
      cartographerAgentReady = true
    },
    tool: { lacode_dispatch: dispatchTool, lacode_context: contextTool, lacode_worker_control: workerControlTool, lacode_status: workerStatusTool },
    event: async ({ event }) => {
      try {
        await observer.onEvent(event)
        if (event.type === "session.idle") {
          const worker = await workerRepository.findBySession(event.properties.sessionID)
          if (worker?.role === "root") void scheduleCartographer(event.properties.sessionID)
          if (worker?.role === "delegated" && worker.agent === cartographerAgentName) {
            const lifecycle = await maintainProjectKnowledge(knowledgeRepository)
            const audit = await auditProjectKnowledge(knowledgeRepository)
            const snapshot = cartographerSnapshots.get(event.properties.sessionID)
            if (audit.ok && snapshot && (worker.status === "idle" || worker.status === "completed")) {
              await projectChanges.markSnapshot(snapshot)
            }
            if (worker.status === "idle" || worker.status === "completed" || worker.status === "stopped" || worker.status === "failed") {
              cartographerSnapshots.delete(event.properties.sessionID)
            }
            await log("Cartographer map validation completed", {
              sessionId: event.properties.sessionID,
              removedProvisionalLines: lifecycle.removed.reduce((sum, item) => sum + item.lines, 0),
              issues: audit.issues.length,
              ok: audit.ok,
              ...(audit.issues.length ? { findings: audit.issues.slice(0, 20).map(issue => issue.file + (issue.line ? ":" + issue.line : "") + " [" + issue.kind + "] " + issue.message) } : {}),
            })
          }
        }
      } catch (error) {
        await log("Worker lifecycle event processing failed", {
          eventType: event.type,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
    dispose: async () => {
      clearInterval(watchdogTimer)
      modelWatcher.close()
    },
  }
}

export default LaCode
