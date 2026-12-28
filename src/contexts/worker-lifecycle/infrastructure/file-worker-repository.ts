import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { Worker, WorkerReference } from "../domain/worker.ts"
import { transitionWorker } from "../domain/worker.ts"
import type { ActionObservation } from "../domain/action.ts"
import type { ActionRecurrence, ActionDetectorSnapshot } from "../domain/action-recurrence.ts"
import type { FailureObservation, FailureDecision, FailurePolicySnapshot } from "../domain/failure-recurrence.ts"
import type { WorkerRepository, WorkerActionRecord, WorkerFailureRecord } from "../application/ports.ts"

type PersistedState = {
  version: 1
  workers: Record<string, Worker>
  actions: Record<string, WorkerActionRecord[]>
  failures: WorkerFailureRecord[]
  policies: { actions?: ActionDetectorSnapshot; failures?: FailurePolicySnapshot }
}
const emptyState = (): PersistedState => ({ version: 1, workers: {}, actions: {}, failures: [], policies: {} })
const MAX_ACTIONS_PER_WORKER = 256
const MAX_FAILURES = 1000
const LOCK_STALE_MS = 60_000
const LOCK_WAIT_MS = 10_000

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
  const started = Date.now()
  while (true) {
    try {
      await mkdir(lockPath)
      await writeFile(join(lockPath, "owner"), JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }))
      return async () => { await rm(lockPath, { recursive: true, force: true }) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      try {
        const info = await stat(lockPath)
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await rm(lockPath, { recursive: true, force: true })
          continue
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue
        throw statError
      }
      if (Date.now() - started > LOCK_WAIT_MS) throw new Error("Timed out acquiring LaCode worker-state lock")
      await pause(25 + Math.floor(Math.random() * 50))
    }
  }
}

export class FileWorkerRepository implements WorkerRepository {
  private readonly filePath: string
  private readonly lockPath: string
  constructor(stateDirectory: string, projectKey: string) {
    const key = createHash("sha256").update(projectKey).digest("hex").slice(0, 32)
    const directory = join(stateDirectory, "lacode", key)
    this.filePath = join(directory, "worker-lifecycle.json")
    this.lockPath = join(directory, "worker-lifecycle.lock")
  }

  private async read(): Promise<PersistedState> {
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as PersistedState
      if (parsed.version !== 1 || !parsed.workers || !parsed.actions || !Array.isArray(parsed.failures)) {
        throw new Error("Unsupported or corrupt LaCode worker-state file")
      }
      return parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState()
      throw error
    }
  }

  private async transact<T>(operation: (state: PersistedState) => T | Promise<T>): Promise<T> {
    await mkdir(dirname(this.filePath), { recursive: true })
    const release = await acquireLock(this.lockPath)
    try {
      const state = await this.read()
      const result = await operation(state)
      const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600 })
      await rename(temporary, this.filePath)
      return result
    } finally {
      await release()
    }
  }

  private async query<T>(operation: (state: PersistedState) => T): Promise<T> {
    await mkdir(dirname(this.filePath), { recursive: true })
    const release = await acquireLock(this.lockPath)
    try { return operation(await this.read()) }
    finally { await release() }
  }

  find(workerId: string) { return this.query(state => state.workers[workerId]) }
  findBySession(sessionHandle: string) {
    return this.query(state => Object.values(state.workers).find(worker => worker.reference.sessionHandle === sessionHandle))
  }
  list() { return this.query(state => Object.values(state.workers).map(worker => ({ ...worker, reference: { ...worker.reference } }))) }

  create(worker: Worker) {
    return this.transact(state => {
      const existing = state.workers[worker.id]
      if (existing && existing.reference.sessionHandle !== worker.reference.sessionHandle) {
        throw new Error(`Worker identity collision: ${worker.id}`)
      }
      state.workers[worker.id] = worker
    })
  }

  save(worker: Worker) {
    return this.transact(state => {
      const current = state.workers[worker.id]
      if (!current) throw new Error(`Unknown worker: ${worker.id}`)
      if (worker.updatedAt < current.updatedAt) throw new Error("Cannot persist an older worker revision")
      if (current.reference.sessionHandle !== worker.reference.sessionHandle) throw new Error("Worker runtime reference is immutable")
      state.workers[worker.id] = worker
    })
  }

  recordAction(workerId: string, action: ActionObservation, signature: string, recurrence?: ActionRecurrence) {
    return this.transact(state => {
      const records = state.actions[workerId] ?? []
      if (records.some(record => record.callId === action.callId)) return
      records.push({
        workerId,
        callId: action.callId,
        signature,
        occurredAt: Date.now(),
        ...(recurrence ? { recurrence } : {}),
      })
      state.actions[workerId] = records.slice(-MAX_ACTIONS_PER_WORKER)
    })
  }

  recordFailure(observation: FailureObservation, decision: FailureDecision) {
    return this.transact(state => {
      state.failures.push({ observation, decision })
      if (state.failures.length > MAX_FAILURES) state.failures.splice(0, state.failures.length - MAX_FAILURES)
      const worker = state.workers[observation.workerId]
      if (worker && worker.status !== "completed" && worker.status !== "failed") {
        const next = worker.status === "stopped" ? worker : transitionWorker(worker, "stopped", Math.max(observation.occurredAt, worker.updatedAt), decision.reason ?? observation.cause).worker
        state.workers[observation.workerId] = { ...next, activeToolCalls: [], lastFailureCause: observation.cause, terminalReason: decision.reason ?? observation.cause }
      }
    })
  }

  recordRecurrenceStop(workerId: string, reference: WorkerReference, recurrence: ActionRecurrence, stopped: boolean, now: number, detail?: string) {
    return this.transact(state => {
      const worker = state.workers[workerId]
      if (!worker || worker.reference.sessionHandle !== reference.sessionHandle) return
      const next = stopped ? "stopped" : "unknown"
      const reason = stopped
        ? detail ?? `Action recurrence detected: ${recurrence.kind}`
        : `${recurrence.kind} abort pending: ${detail ?? "OpenCode did not confirm the abort"}`
      const transition = transitionWorker(worker, next, Math.max(now, worker.updatedAt), reason)
      state.workers[workerId] = stopped
        ? { ...transition.worker, activeToolCalls: [], stopAttempts: 0, stopRequestedAt: undefined }
        : { ...transition.worker, stopAttempts: (worker.stopAttempts ?? 0) + 1, stopRequestedAt: now }
    })
  }

  recordStop(workerId: string, stopped: boolean, now: number, reason: string) {
    return this.transact(state => {
      const worker = state.workers[workerId]
      if (!worker) throw new Error(`Unknown worker: ${workerId}`)
      const next = stopped ? "stopped" : "unknown"
      const updated = transitionWorker(worker, next, Math.max(now, worker.updatedAt), reason).worker
      state.workers[workerId] = stopped
        ? { ...updated, activeToolCalls: [], stopAttempts: 0, stopRequestedAt: undefined }
        : { ...updated, stopAttempts: (worker.stopAttempts ?? 0) + 1, stopRequestedAt: now }
    })
  }

  loadPolicySnapshots() {
    return this.query(state => ({
      ...(state.policies.actions ? { actions: state.policies.actions } : {}),
      ...(state.policies.failures ? { failures: state.policies.failures } : {}),
    }))
  }
  savePolicySnapshots(snapshots: { actions: ActionDetectorSnapshot; failures: FailurePolicySnapshot }) {
    return this.transact(state => { state.policies = snapshots })
  }
}
