import { tool } from "@opencode-ai/plugin"
import { estimateOperationalSuitability, operationalRates, type OperationalAggregate, type OperationalStatistics } from "../../domain/operational-statistics.ts"

type OperationalTelemetryReader = { snapshot(): Promise<OperationalStatistics> }

function count(value: number): string {
  return new Intl.NumberFormat("en", { maximumFractionDigits: 0 }).format(value)
}
function percent(value: number | undefined): string {
  return value === undefined ? "—" : (value * 100).toFixed(1) + "%"
}
function average(value: number | undefined): string {
  return value === undefined ? "—" : count(Math.round(value))
}
function renderGroup(title: string, records: Record<string, OperationalAggregate>): string[] {
  const entries = Object.entries(records).sort((a, b) => b[1].attempted - a[1].attempted || a[0].localeCompare(b[0]))
  if (!entries.length) return [title, "(no observations yet)"]
  const headers = ["IDENTITY", "ATTEMPTS", "DONE", "FAILED", "ABORT", "STALL", "COMPLETE", "CONF", "IN TOKENS", "OUT TOKENS", "LIMITS", "TOKENS/LIMIT", "TASKS/LIMIT", "LIMIT CONF"]
  const rows = entries.map(([identity, stats]) => {
    const rates = operationalRates(stats)
    const estimate = estimateOperationalSuitability(stats)
    return [
      identity, count(stats.attempted), count(stats.completed), count(stats.failed),
      count(stats.aborted), count(stats.stalled), percent(rates.completionRate),
      percent(estimate.reliabilityConfidence), count(stats.inputTokens), count(stats.outputTokens),
      count(stats.rateLimitEvents), average(rates.averageTokensPerRateLimit),
      average(rates.averageTasksPerRateLimit), percent(estimate.rateLimitConfidence),
    ]
  })
  const widths = headers.map((header, index) => Math.min(32, Math.max(header.length, ...rows.map(row => row[index].length))))
  const format = (row: string[]) => row.map((cell, index) =>
    cell.length > widths[index] ? cell.slice(0, widths[index] - 1) + "…" : cell.padEnd(widths[index]),
  ).join("  ")
  return [title, format(headers), widths.map(width => "─".repeat(width)).join("  "), ...rows.map(format)]
}

export function createPoolStatsTool(telemetry: OperationalTelemetryReader) {
  return tool({
    description: "Show LaCode's observed model, provider, and shared quota-bucket execution statistics, including success rates, token totals, and work processed before rate limits.",
    args: {},
    execute: async () => {
      const snapshot = await telemetry.snapshot()
      const hasData = Object.values(snapshot.models).some(value => value.attempted > 0 || value.rateLimitEvents > 0) ||
        Object.values(snapshot.providers).some(value => value.attempted > 0 || value.rateLimitEvents > 0)
      if (!hasData) return "No operational execution observations have been recorded yet."
      const lines = [
        "LaCode operational statistics",
        "Completion is completed worker runs divided by observed runs. CONF and LIMIT CONF show evidence confidence; token totals are cumulative.",
        "",
        ...renderGroup("MODELS", snapshot.models),
        "",
        ...renderGroup("PROVIDERS", snapshot.providers),
        "",
        ...renderGroup("SHARED QUOTA BUCKETS", snapshot.buckets),
      ]
      return lines.join("\n")
    },
  })
}
