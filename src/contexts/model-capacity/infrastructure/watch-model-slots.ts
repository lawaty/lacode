import { watch, type FSWatcher } from "node:fs"
import { mkdir } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { homedir } from "node:os"
import { resolveModelSlots, type ModelSlotSource } from "./resolve-model-slots.ts"

export function watchModelSlots(options: {
  models?: unknown
  modelsFile?: string
  configDirectory?: string
  debounceMs?: number
  apply: (source: ModelSlotSource) => Promise<void>
  onError?: (error: unknown) => void
}): { close: () => void } {
  if (options.models !== undefined) return { close: () => {} }
  const explicit = options.modelsFile ? resolve(options.modelsFile) : undefined
  const directory = explicit ? dirname(explicit) : options.configDirectory ?? join(homedir(), ".config", "lacode")
  const watchedName = explicit ? basename(explicit) : undefined
  let watcher: FSWatcher | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let pending: ModelSlotSource | undefined
  let closed = false

  const report = (error: unknown) => options.onError?.(error)
  const discardPending = () => {
    pending = undefined
    if (retry) clearTimeout(retry)
    retry = undefined
  }
  const applyPending = async () => {
    if (closed || !pending) return
    try {
      await options.apply(pending)
      pending = undefined
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/claim is active|capacity claim is active|active capacity/i.test(message)) {
        if (retry) clearTimeout(retry)
        retry = setTimeout(() => { void applyPending() }, 1500)
        retry.unref?.()
      } else {
        pending = undefined
        report(error)
      }
    }
  }
  const reload = async () => {
    try {
      const source = await resolveModelSlots({
        ...(options.modelsFile ? { modelsFile: options.modelsFile } : {}),
        ...(options.configDirectory ? { configDirectory: options.configDirectory } : {}),
      })
      if (!source.slots.length) {
        discardPending()
        report(new Error(source.problems.join("; ") || "Model pool reload produced no usable slots"))
        return
      }
      pending = source
      await applyPending()
    } catch (error) {
      discardPending()
      report(error)
    }
  }
  const schedule = () => {
    if (debounce) clearTimeout(debounce)
    debounce = setTimeout(() => { void reload() }, options.debounceMs ?? 250)
    debounce.unref?.()
  }

  void mkdir(directory, { recursive: true }).then(() => {
    if (closed) return
    watcher = watch(directory, { persistent: false, encoding: "utf8" }, (_event, filename) => {
      const relevant = watchedName
        ? filename === watchedName
        : filename === "pool.txt" || filename === "pool.json"
      if (!filename || relevant) schedule()
    })
    watcher.on("error", report)
  }).catch(report)

  return {
    close: () => {
      closed = true
      if (debounce) clearTimeout(debounce)
      if (retry) clearTimeout(retry)
      watcher?.close()
    },
  }
}
