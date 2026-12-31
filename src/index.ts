import type { Plugin } from "@opencode-ai/plugin"
import { FileWorkerRepository } from "./contexts/worker-lifecycle/infrastructure/file-worker-repository.ts"
import { isTerminal } from "./contexts/worker-lifecycle/domain/worker.ts"
import { OpenCodeWorkerRuntime } from "./contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-runtime.ts"
import { OpenCodeWorkerObserver } from "./contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-observer.ts"
import { createWorkerLifecycle } from "./contexts/worker-lifecycle/application/create-worker-lifecycle.ts"
import { createRunWorkerWatchdog } from "./contexts/worker-lifecycle/application/run-watchdog.ts"
import { DEFAULT_WATCHDOG_POLICY, normalizeWatchdogPolicy } from "./contexts/worker-lifecycle/domain/watchdog.ts"
import { FileModelCapacityRepository } from "./contexts/model-capacity/infrastructure/file-model-capacity-repository.ts"
import { resolveModelSlots } from "./contexts/model-capacity/infrastructure/resolve-model-slots.ts"
import { createOpenCodeModelAvailabilityLoader } from "./contexts/model-capacity/infrastructure/opencode/open-code-model-availability.ts"
import { watchModelSlots } from "./contexts/model-capacity/infrastructure/watch-model-slots.ts"
import { createModelCapacity } from "./contexts/model-capacity/application/create-model-capacity.ts"
import { createPoolStatusTool } from "./contexts/model-capacity/infrastructure/opencode/pool-status-tool.ts"
import { createPoolStatsTool } from "./contexts/model-capacity/infrastructure/opencode/pool-stats-tool.ts"
import { createOpenCodePoolCatalogueReader } from "./contexts/model-capacity/infrastructure/opencode/open-code-pool-catalogue.ts"
import { createProviderQuotaManifestReader, createManifestBackedPoolPolicyReader } from "./contexts/model-capacity/infrastructure/provider-quota-manifest-reader.ts"
import { providerQuotaDomain } from "./contexts/model-capacity/domain/provider-quota-policy.ts"
import { createPrimaryPoolRefresher } from "./contexts/model-capacity/application/refresh-primary-pool.ts"
import { createPoolRefreshScheduler } from "./contexts/model-capacity/application/create-pool-refresh-scheduler.ts"
import { createOpenCodePermissionPolicy } from "./contexts/permission-policy/infrastructure/opencode/open-code-permission-policy.ts"
import { loadRemoteEnvironment } from "./contexts/remote-access/infrastructure/remote-environment.ts"
import { isRemoteExecution, resolveRemoteEndpoint } from "./contexts/remote-access/domain/remote-endpoint.ts"
import { SshCommandTransport } from "./contexts/remote-access/infrastructure/ssh-command-transport.ts"
import { sendRemoteNotification } from "./contexts/remote-access/application/send-remote-notification.ts"
import { deliverDesktopNotification } from "./contexts/remote-access/infrastructure/desktop-notification.ts"
import { YKB_AGENT_NAME, createYkbAgentDefinition } from "./contexts/autonomous-agent/infrastructure/opencode/ykb-agent.ts"
import { REVIEW_AGENT_NAME, createReviewAgentDefinition } from "./contexts/review/infrastructure/opencode/review-agent.ts"
import { assistantUsage } from "./contexts/model-capacity/domain/paid-reserve.ts"
import { providerOf, quotaBucket } from "./contexts/model-capacity/domain/routing.ts"
import { createOperationalTelemetry } from "./contexts/model-capacity/application/record-operational-telemetry.ts"
import { createWorkerFailureRecorder } from "./contexts/model-capacity/infrastructure/opencode/worker-failure-recorder.ts"
import { FileDispatchRepository } from "./contexts/dispatch/infrastructure/file-dispatch-repository.ts"
import { OpenCodeDispatchRuntime } from "./contexts/dispatch/infrastructure/opencode/open-code-dispatch-runtime.ts"
import { createLaCodeDispatchTool } from "./contexts/dispatch/infrastructure/opencode/lacode-dispatch-tool.ts"
import { createDispatchCoordinator } from "./contexts/dispatch/application/create-dispatch-coordinator.ts"
import { createWorkerNotificationService } from "./contexts/session-experience/application/create-worker-notification-service.ts"
import { createSessionNotificationService } from "./contexts/session-experience/application/create-session-notification-service.ts"
import { createOpenCodeSessionNotificationObserver } from "./contexts/session-experience/infrastructure/opencode/open-code-session-notification-observer.ts"
import { FileNotificationClaimStore } from "./contexts/session-experience/infrastructure/file-notification-claim-store.ts"
import { OpenCodeNotificationRuntime } from "./contexts/session-experience/infrastructure/opencode/open-code-notification-runtime.ts"
import { createWorkerControlTool } from "./contexts/session-experience/infrastructure/opencode/worker-control-tool.ts"
import { createWorkerStatusTool } from "./contexts/session-experience/infrastructure/opencode/worker-status-tool.ts"
import { CARTOGRAPHER_AGENT_NAME, createCartographerAgentDefinition } from "./contexts/project-knowledge/infrastructure/opencode/cartographer-agent.ts"
import { ProjectChangeTracker } from "./contexts/project-knowledge/infrastructure/project-change-tracker.ts"
import { createCartographerScheduler } from "./contexts/project-knowledge/application/create-cartographer-scheduler.ts"
import { OpenCodeCartographerDispatcher } from "./contexts/project-knowledge/infrastructure/opencode/open-code-cartographer-dispatcher.ts"
import { OpenCodeCartographerObserver } from "./contexts/project-knowledge/infrastructure/opencode/open-code-cartographer-observer.ts"
import { createLaCodeContextTool } from "./contexts/project-knowledge/infrastructure/opencode/lacode-context-tool.ts"
import { FileProjectKnowledgeRepository } from "./contexts/project-knowledge/infrastructure/file-project-knowledge-repository.ts"
import { createPoolCommand } from "./contexts/model-capacity/infrastructure/opencode/pool-command.ts"
import { createWorkerCommands } from "./contexts/session-experience/infrastructure/opencode/worker-commands.ts"
import { createContextCommands } from "./contexts/project-knowledge/infrastructure/opencode/context-commands.ts"

const LaCode: Plugin = async ({ client, directory, worktree }, pluginOptions = {}) => {
  const settings = pluginOptions as {
    models?: unknown
    yolo?: boolean
    modelsFile?: string
    paidReserve?: unknown
    watchdog?: Partial<typeof DEFAULT_WATCHDOG_POLICY>
    cartographer?: { enabled?: boolean }
    permissionPolicy?: { yolo?: boolean }
    sessionExperience?: { notifications?: boolean; includeWorkerOutput?: boolean; maxOutputCharacters?: number }
    poolBuilder?: { enabled?: boolean; intervalMs?: number; poolSize?: number; excludedModels?: string[] }
  }
  const permissionPolicy = createOpenCodePermissionPolicy(settings.permissionPolicy?.yolo ?? (settings.yolo === true), client)
  const remoteMarker = await loadRemoteEnvironment({ configHome: process.env.XDG_CONFIG_HOME })
  const remoteEndpoint = resolveRemoteEndpoint(process.env, remoteMarker)
  const remoteExecution = isRemoteExecution(process.env, remoteMarker)
  const desktopNotification = remoteExecution
    ? remoteEndpoint
      ? { send: (notification: { title: string; message: string; urgency: "low" | "normal" | "critical"; requestIDs?: string[]; sessionID?: string; sound?: "done" | "question" | "permission" | "error" | "none" }) =>
          sendRemoteNotification({ endpoint: remoteEndpoint, transport: new SshCommandTransport(), notification }) }
      : undefined
    : { send: (notification: { title: string; message: string; urgency: "low" | "normal" | "critical"; requestIDs?: string[]; sessionID?: string; sound?: "done" | "question" | "permission" | "error" | "none" }) =>
        deliverDesktopNotification(notification) }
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

  const soundEnabled = () => settings.sessionExperience?.sound !== false &&
    !["0", "false", "off", "no"].includes((process.env.LACODE_SOUND ?? "").trim().toLowerCase())
  const sessionNotificationService = desktopNotification
    ? createSessionNotificationService({ delivery: desktopNotification, soundEnabled, log })
    : undefined
  const notificationClaims = new FileNotificationClaimStore(paths.data.state)


  const knowledgeRepository = new FileProjectKnowledgeRepository(directory)
  await knowledgeRepository.ensureVocabulary()
  const workerRepository = new FileWorkerRepository(paths.data.state, worktree || directory)
  const sessionNotificationObserver = sessionNotificationService && settings.sessionExperience?.notifications !== false
    ? createOpenCodeSessionNotificationObserver({
        client,
        directory,
        notifications: sessionNotificationService,
        isYoloEnabled: permissionPolicy.isEnabled,
        isYoloPermission: permissionPolicy.isYoloPermission,
        claims: notificationClaims,
        hasActiveWorkers: async sessionID => (await workerRepository.list()).some(worker => worker.role === "delegated" && worker.targetId === sessionID && !isTerminal(worker)),
        log,
      })
    : undefined
  const capacityRepository = new FileModelCapacityRepository(paths.data.state)
  const operationalTelemetry = createOperationalTelemetry({ repository: capacityRepository })
  const providerQuotaManifest = createProviderQuotaManifestReader({
    onProblem: message => { void log("Provider quota manifest: " + message) },
  })
  const quotaBucketForWorker = async (worker: import("./contexts/worker-lifecycle/domain/worker.ts").Worker) => {
    const state = await capacityRepository.load()
    // Attribute quota-window telemetry to the model that actually executed,
    // not merely the slot's originally routed model after a session resume.
    const slot = state.slots.find(item => item.index === worker.capacitySlotIndex && item.model === worker.actualModel) ??
      state.slots.find(item => item.model === worker.actualModel)
    const provider = providerOf(worker.actualModel)
    if (slot) return quotaBucket(slot)
    const policies = await providerQuotaManifest.read()
    return providerQuotaDomain(provider, worker.actualModel, policies[provider])
  }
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

  const loadAvailability = createOpenCodeModelAvailabilityLoader(client, directory)
  const modelCapacity = await createModelCapacity({
    repository: capacityRepository,
    availability: async () => {
      const capacityState = await capacityRepository.load()
      return loadAvailability(capacityState.slots)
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
    if (!saved.slots.length) await log("No manual model slots are configured.")
  }

  let autoPoolScheduler: { close: () => void } | undefined
  const mayAutoBuildPool = settings.poolBuilder?.enabled !== false &&
    settings.models === undefined && settings.modelsFile === undefined &&
    modelSource.origin === "not configured" && modelSource.problems.length === 1
  if (mayAutoBuildPool) {
    const policy = createManifestBackedPoolPolicyReader({
      base: {
        poolSize: settings.poolBuilder?.poolSize ?? 14,
        goProvider: "opencode-go",
        freeProvider: "opencode",
        goParallelTarget: 8,
        otherParallelTarget: 8,
        goWeight: 4,
        otherWeight: 1,
        freeWeight: 3,
        minimumContext: 100_000,
        minimumScore: 55,
        excludedModels: new Set((settings.poolBuilder?.excludedModels ?? []).map(model => model.trim()).filter(Boolean)),
      },
      manifest: providerQuotaManifest,
    })
    const refresher = createPrimaryPoolRefresher({
      catalogue: createOpenCodePoolCatalogueReader(client, directory),
      statistics: operationalTelemetry,
      policy,
      slots: modelCapacity,
    })
    autoPoolScheduler = createPoolRefreshScheduler({
      refresh: () => refresher.refresh(),
      intervalMs: settings.poolBuilder?.intervalMs,
      onResult: result => { void log("Automatic model pool refresh", result as Record<string, unknown>) },
      onError: error => { void log("Automatic model pool refresh failed; retaining the last healthy pool.", {
        error: error instanceof Error ? error.message : String(error),
      }) },
    })
  }

  const modelWatcher = watchModelSlots({
    models: settings.models,
    modelsFile: settings.modelsFile,
    apply: async source => {
      autoPoolScheduler?.close()
      autoPoolScheduler = undefined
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
        model: worker.actualModel,
      }).then(result => result.acquired)
    },
    capacityRestore: worker => {
      if (!worker.capacityClaimId || worker.capacitySlotIndex === undefined) return Promise.resolve(true)
      return modelCapacity.restoreClaim({
        id: worker.capacityClaimId,
        slotIndex: worker.capacitySlotIndex,
        ownerSession: worker.targetId,
        workerSession: worker.reference.sessionHandle,
        model: worker.actualModel,
      }).then(result => result.acquired)
    },
  })
  const poolStatusTool = createPoolStatusTool(modelCapacity)
  const poolStatsTool = createPoolStatsTool(operationalTelemetry)
  const dispatchRepository = new FileDispatchRepository(paths.data.state, worktree || directory)
  const dispatchRuntime = new OpenCodeDispatchRuntime(client, directory)
  const dispatchCoordinator = await createDispatchCoordinator({
    repository: dispatchRepository,
    capacity: modelCapacity,
    workers: lifecycle,
    runtime: dispatchRuntime,
  })
  const dispatchTool = createLaCodeDispatchTool(dispatchCoordinator, client, directory, workerRepository)
  let cartographerAgentReady = false
  const workerControlTool = createWorkerControlTool(lifecycle, dispatchCoordinator, client, directory)
  const workerStatusTool = createWorkerStatusTool(workerRepository)
  const cartographerAgentName = CARTOGRAPHER_AGENT_NAME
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
    desktopNotification,
    soundEnabled,
    preferences: { read: async () => settings.sessionExperience ?? {}, write: async () => {} },
    log,
  })
  const observer = new OpenCodeWorkerObserver(
    client, directory, workerRepository, lifecycle, log,
    (model, slotIndex) => modelCapacity.authoritativeSuccess(model, slotIndex).then(() => undefined),
    createWorkerFailureRecorder(modelCapacity),
    notifications,
    async (worker, outcome) => {
      if (!worker.actualModel || worker.actualModel === "unknown" || !worker.actualModel.includes("/")) return
      const provider = providerOf(worker.actualModel)
      let inputTokens = 0
      let outputTokens = 0
      let durationMs = 0
      try {
        const messages = await client.session.messages({ path: { id: worker.reference.sessionHandle }, query: { directory } })
        if (!messages.error) {
          const relevant = (messages.data ?? []).filter(message => {
            const info = message.info as typeof message.info & { time?: { created?: number; completed?: number } }
            return info?.role === "assistant" && typeof info.time?.created === "number" && info.time.created >= worker.runStartedAt
          })
          const usage = assistantUsage(relevant)
          inputTokens = usage.input
          outputTokens = usage.output
          durationMs = relevant.reduce((max, message) => {
            const info = message.info as typeof message.info & { time?: { completed?: number } }
            const completed = info?.time?.completed
            return typeof completed === "number" ? Math.max(max, completed - worker.runStartedAt) : max
          }, 0)
        }
      } catch (error) {
        await log("Unable to retrieve execution token usage for operational telemetry", {
          workerId: worker.id, error: error instanceof Error ? error.message : String(error),
        })
      }
      await operationalTelemetry.recordExecution({
        executionId: worker.id + ":run:" + worker.runStartedAt,
        model: worker.actualModel, provider, quotaBucket: await quotaBucketForWorker(worker),
        outcome, inputTokens, outputTokens, durationMs,
      })
    },
    async (worker, cause) => {
      if (!worker.actualModel || worker.actualModel === "unknown" || !worker.actualModel.includes("/")) return
      const provider = providerOf(worker.actualModel)
      await operationalTelemetry.recordRateLimit({
        eventId: worker.id + ":run:" + worker.runStartedAt + ":limit:" + cause,
        model: worker.actualModel, provider, quotaBucket: await quotaBucketForWorker(worker),
      })
    },
  )
  let watchdogPolicy = DEFAULT_WATCHDOG_POLICY
  try {
    watchdogPolicy = normalizeWatchdogPolicy(settings.watchdog)
  } catch (error) {
    await log("Invalid watchdog policy; using safe defaults.", {
      error: error instanceof Error ? error.message : String(error),
    })
  }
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
  const cartographerScheduler = createCartographerScheduler({
    repository: knowledgeRepository,
    changes: projectChanges,
    dispatcher: new OpenCodeCartographerDispatcher(client, directory, dispatchCoordinator, cartographerAgentName),
    workers: {
      hasActiveCartographer: async () => (await workerRepository.list()).some(worker =>
        worker.agent === cartographerAgentName &&
        (worker.status === "starting" || worker.status === "running" || worker.status === "handed-off" || worker.status === "waiting" || worker.status === "stopping" || worker.status === "unknown"),
      ),
    },
    enabled: settings.cartographer?.enabled !== false,
  })
  const contextTool = createLaCodeContextTool(cartographerScheduler, () => cartographerAgentReady)
  const cartographerObserver = new OpenCodeCartographerObserver(
    workerRepository, cartographerScheduler, cartographerAgentName, () => cartographerAgentReady, log,
  )

  const watchdogTimer = setInterval(() => {
    void watchdog().then(() => observer.notifyAllPending()).catch(error => log("Worker watchdog sweep failed", {
      error: error instanceof Error ? error.message : String(error),
    }))
  }, watchdogPolicy.intervalMs)
  watchdogTimer.unref?.()

  return {
    config: async config => {
      const mutable = config as unknown as { agent?: Record<string, unknown>; command?: Record<string, unknown> }
      mutable.agent ??= {}
      mutable.command ??= {}
      const commands = {
        pool: createPoolCommand(),
        ...createWorkerCommands(),
        ...createContextCommands(),
      }
      for (const [name, definition] of Object.entries(commands)) {
        if (mutable.command[name] === undefined) mutable.command[name] = definition
        else await log("Command name is already defined by the project; preserving the existing definition.", { command: name })
      }
      for (const [name, definition] of [
        [YKB_AGENT_NAME, createYkbAgentDefinition()],
        [REVIEW_AGENT_NAME, createReviewAgentDefinition()],
      ] as const) {
        if (mutable.agent[name] === undefined) mutable.agent[name] = definition
        else await log("Agent name is already defined by the project; preserving the existing definition.", { agent: name })
      }
      if (mutable.agent[cartographerAgentName]) {
        await log("Cartographer agent name is already defined by the project; preserving that definition and disabling LaCode Cartographer automation.", {
          agent: cartographerAgentName,
        })
      } else {
        mutable.agent[cartographerAgentName] = createCartographerAgentDefinition()
        cartographerAgentReady = true
      }
    },
    tool: { lacode_dispatch: dispatchTool, lacode_context: contextTool, lacode_worker_control: workerControlTool, lacode_status: workerStatusTool, lacode_pool_status: poolStatusTool, lacode_pool_stats: poolStatsTool },
    "permission.ask": permissionPolicy.onPermissionAsk,
    event: async ({ event }) => {
      try {
        await permissionPolicy.onEvent(event)
      } catch (error) {
        await log("Permission policy event processing failed", { error: error instanceof Error ? error.message : String(error) })
      }
      try {
        await observer.onEvent(event)
      } catch (error) {
        await log("Worker Lifecycle event processing failed", {
          eventType: event.type,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      try {
        await cartographerObserver.onEvent(event)
      } catch (error) {
        await log("Project Knowledge event processing failed", {
          eventType: event.type,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      try {
        await sessionNotificationObserver?.onEvent(event)
      } catch (error) {
        await log("Session notification event processing failed", {
          eventType: event.type,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
    dispose: async () => {
      clearInterval(watchdogTimer)
      modelWatcher.close()
      autoPoolScheduler?.close()
      sessionNotificationObserver?.dispose()
    },
  }
}

export default LaCode
