function boundedInterval(value: number | undefined, fallback: number, maximum: number): number {
  return Number.isFinite(value)
    ? Math.max(60_000, Math.min(maximum, Math.floor(value!)))
    : fallback
}

export function createPoolRefreshScheduler(options: {
  refresh: () => Promise<unknown>
  intervalMs?: number
  retryIntervalMs?: number
  onResult?: (result: unknown) => void
  onError?: (error: unknown) => void
}) {
  const intervalMs = boundedInterval(options.intervalMs, 15 * 60_000, 24 * 60 * 60_000)
  const retryIntervalMs = boundedInterval(options.retryIntervalMs, 60_000, 60 * 60_000)
  let closed = false
  let running = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const schedule = (delay: number) => {
    if (closed) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void refresh()
    }, delay)
    timer.unref?.()
  }

  const refresh = async () => {
    if (closed || running) return
    running = true
    let nextDelay = intervalMs
    try {
      const result = await options.refresh()
      if (result && typeof result === "object" && "applied" in result && result.applied === false) {
        nextDelay = retryIntervalMs
      }
      if (!closed) options.onResult?.(result)
    } catch (error) {
      nextDelay = retryIntervalMs
      if (!closed) {
        try { options.onError?.(error) } catch { /* logging must not stop future refreshes */ }
      }
    } finally {
      running = false
      schedule(nextDelay)
    }
  }

  void refresh()
  return {
    refresh,
    close() {
      closed = true
      if (timer) clearTimeout(timer)
      timer = undefined
    },
  }
}
