export function createPoolRefreshScheduler(options: {
  refresh: () => Promise<unknown>
  intervalMs?: number
  onResult?: (result: unknown) => void
  onError?: (error: unknown) => void
}) {
  const requestedInterval = options.intervalMs
  const intervalMs = Number.isFinite(requestedInterval)
    ? Math.max(60_000, Math.min(24 * 60 * 60_000, Math.floor(requestedInterval!)))
    : 15 * 60_000
  let closed = false
  let running = false
  const refresh = async () => {
    if (closed || running) return
    running = true
    try {
      const result = await options.refresh()
      if (!closed) options.onResult?.(result)
    } catch (error) {
      if (!closed) options.onError?.(error)
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => { void refresh() }, intervalMs)
  timer.unref?.()
  void refresh()
  return {
    refresh,
    close() {
      closed = true
      clearInterval(timer)
    },
  }
}
