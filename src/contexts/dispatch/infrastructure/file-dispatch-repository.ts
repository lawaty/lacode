import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { DispatchAttemptRecord } from "../domain/dispatch.ts"
import type { DispatchRepository } from "../application/ports.ts"

type DispatchState = { version: 1; attempts: DispatchAttemptRecord[] }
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
        if (Date.now() - (await stat(path)).mtimeMs > 60_000) {
          await rm(path, { recursive: true, force: true })
          continue
        }
      } catch (statError) {
        if ((statError as { code?: string }).code === "ENOENT") continue
        throw statError
      }
      if (Date.now() - started > 10_000) throw new Error("Timed out acquiring dispatch state lock")
      await pause(25 + Math.floor(Math.random() * 50))
    }
  }
}

export class FileDispatchRepository implements DispatchRepository {
  private readonly path: string
  private readonly lock: string
  constructor(stateDirectory: string, projectKey: string) {
    const project = createHash("sha256").update(projectKey).digest("hex").slice(0, 24)
    const directory = join(stateDirectory, "lacode", "dispatch", project)
    this.path = join(directory, "attempts.json")
    this.lock = join(directory, "attempts.lock")
  }
  private async read(): Promise<DispatchState> {
    try {
      const state = JSON.parse(await readFile(this.path, "utf8")) as DispatchState
      if (state.version !== 1 || !Array.isArray(state.attempts)) throw new Error("Unsupported or corrupt dispatch state")
      return state
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return { version: 1, attempts: [] }
      throw error
    }
  }
  private async transact<T>(operation: (state: DispatchState) => T | Promise<T>): Promise<T> {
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
  async findAttempt(attemptId: string): Promise<DispatchAttemptRecord | undefined> {
    return this.transact(state => {
      const attempt = state.attempts.find(item => item.id === attemptId)
      return attempt ? { ...attempt } : undefined
    })
  }
  async saveAttempt(attempt: DispatchAttemptRecord): Promise<void> {
    await this.transact(state => {
      const index = state.attempts.findIndex(item => item.id === attempt.id)
      if (index < 0) {
        state.attempts.push({ ...attempt })
        if (state.attempts.length > 2000) {
          const removable = state.attempts
            .filter(item => item.status === "rejected" || item.status === "started")
            .sort((a, b) => a.updatedAt - b.updatedAt)
          const remove = new Set(removable.slice(0, state.attempts.length - 2000).map(item => item.id))
          state.attempts = state.attempts.filter(item => !remove.has(item.id))
        }
        return
      }
      const previous = state.attempts[index]
      if (previous.requestId !== attempt.requestId || previous.slotIndex !== attempt.slotIndex || previous.model !== attempt.model) {
        throw new Error("Dispatch attempt identity cannot be reassigned")
      }
      if (previous.status === "started" && attempt.status !== "started") return
      if (previous.status === "rejected" && attempt.status !== "rejected") return
      state.attempts[index] = { ...attempt, createdAt: previous.createdAt }
    })
  }
}
