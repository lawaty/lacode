import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { emptyModelCapacityState, type ModelCapacityState } from "../domain/state.ts"
import { emptyOperationalStatistics } from "../domain/operational-statistics.ts"
import type { ModelCapacityRepository } from "../application/ports.ts"

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function acquireLock(path: string): Promise<() => Promise<void>> {
  const started = Date.now()
  while (true) {
    try {
      await mkdir(path)
      return async () => rm(path, { recursive: true, force: true })
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error
      try {
        const info = await stat(path)
        if (Date.now() - info.mtimeMs > 60_000) {
          await rm(path, { recursive: true, force: true })
          continue
        }
      } catch (statError) {
        if ((statError as { code?: string }).code === "ENOENT") continue
        throw statError
      }
      if (Date.now() - started > 10_000) throw new Error("Timed out acquiring model-capacity state lock")
      await pause(25 + Math.floor(Math.random() * 50))
    }
  }
}

export class FileModelCapacityRepository implements ModelCapacityRepository {
  private readonly path: string
  private readonly lock: string
  constructor(stateDirectory: string) {
    const directory = join(stateDirectory, "lacode")
    this.path = join(directory, "model-capacity.json")
    this.lock = join(directory, "model-capacity.lock")
  }
  private async read(): Promise<ModelCapacityState> {
    try {
      const state = JSON.parse(await readFile(this.path, "utf8")) as ModelCapacityState
      if ((state.version !== 1 && state.version !== 2 && state.version !== 3) || !Array.isArray(state.slots) || !Array.isArray(state.claims) || !state.quota || !state.paidSpend) {
        throw new Error("Unsupported or corrupt model-capacity state")
      }
      if (!Array.isArray(state.paidSpendEvents) || (!state.paidSpendEvents.length && state.paidSpend.cents > 0)) {
        state.paidSpendEvents = state.paidSpend.cents > 0
          ? [{ at: state.paidSpend.windowStart, cents: state.paidSpend.cents }]
          : []
      }
      state.paidUsage ??= {}
      state.operational ??= emptyOperationalStatistics()
      state.version = 3
      state.quota.cooldowns ??= {}
      state.quota.strikes ??= {}
      state.quota.quarantined ??= []
      state.quota.quarantinedSlots ??= []
      return state
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return emptyModelCapacityState()
      throw error
    }
  }
  async load(): Promise<ModelCapacityState> {
    await mkdir(dirname(this.path), { recursive: true })
    const release = await acquireLock(this.lock)
    try { return await this.read() }
    finally { await release() }
  }
  async transact<T>(operation: (state: ModelCapacityState) => T | Promise<T>): Promise<T> {
    await mkdir(dirname(this.path), { recursive: true })
    const release = await acquireLock(this.lock)
    try {
      const state = await this.read()
      const result = await operation(state)
      const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600 })
      await rename(temporary, this.path)
      return result
    } finally {
      await release()
    }
  }
}
