import { tool } from "@opencode-ai/plugin"
import type { ReturnType } from "typescript"

type CapacityStatus = {
  status: () => Promise<{
    observedAt: number
    activeSessions: number
    maxParallelSessions: number
    dispatchableSlots: number
    configuredSlots: number
    slots: Array<{
      index: number
      model: string
      role: string
      state: string
      activeSessions: number
      maxParallelSessions: number
      remainingSessions: number
      cooldownUntil?: number
      cooldownRemainingMs?: number
      reason?: string
    }>
  }>
}

function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000))
  if (seconds < 60) return seconds + "s"
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  if (minutes < 60) return minutes + "m " + remainder + "s"
  const hours = Math.floor(minutes / 60)
  return hours + "h " + (minutes % 60) + "m"
}

export function createPoolStatusTool(capacity: CapacityStatus) {
  return tool({
    description: "Show the live LaCode model pool: each slot's availability, active and maximum parallel sessions, cooldown countdown, and routing role.",
    args: {},
    execute: async () => {
      const snapshot = await capacity.status()
      if (!snapshot.configuredSlots) return "No LaCode model slots are configured."
      const headers = ["#", "MODEL", "ROLE", "STATE", "SESSIONS", "COOLDOWN"]
      const rows = snapshot.slots.map(slot => [
        String(slot.index),
        slot.model,
        slot.role,
        slot.state,
        slot.activeSessions + "/" + slot.maxParallelSessions,
        slot.cooldownRemainingMs === undefined ? "—" : duration(slot.cooldownRemainingMs),
      ])
      const widths = headers.map((header, index) =>
        Math.min(36, Math.max(header.length, ...rows.map(row => row[index].length))),
      )
      const format = (row: string[]) => row.map((cell, index) =>
        cell.length > widths[index] ? cell.slice(0, widths[index] - 1) + "…" : cell.padEnd(widths[index]),
      ).join("  ")
      const lines = [format(headers), widths.map(width => "─".repeat(width)).join("  "), ...rows.map(format)]
      const reasons = snapshot.slots.filter(slot => slot.reason).map(slot =>
        "#" + slot.index + " " + slot.model + ": " + slot.reason +
        (slot.cooldownUntil ? " (until " + new Date(slot.cooldownUntil).toLocaleTimeString() + ")" : ""),
      )
      lines.push("")
      lines.push("Active sessions: " + snapshot.activeSessions + "/" + snapshot.maxParallelSessions)
      lines.push("Dispatchable slots: " + snapshot.dispatchableSlots + "/" + snapshot.configuredSlots)
      lines.push("Updated: " + new Date(snapshot.observedAt).toLocaleTimeString())
      if (reasons.length) lines.push("", ...reasons)
      return lines.join("\n")
    },
  })
}
