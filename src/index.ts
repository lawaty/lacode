// LaCode — the published plugin. This file is the ONLY module in `src/` that
// exports a plugin, and it is the package's `.` export.
//
// WHY ONLY ONE: opencode loads every file under `plugins/`, calls EVERY export of
// each one with the plugin input, and uses the return value as that file's hooks
// object. A second export returning `undefined` poisons the shared hook registry
// and stops the process starting. So `src/plugins/*.ts` are hook FACTORIES --
// plain async functions returning hook objects -- and this file calls them and
// merges what they return into one hooks object.
//
// ---------------------------------------------------------------------------
// PUBLIC API
// ---------------------------------------------------------------------------
//
//   // opencode.json / opencode.jsonc
//   { "plugin": [["@lawaty/lacode", { /* options, all optional */ }]] }
//
//   PluginOptions (Record<string, unknown>):
//
//     enabled?: boolean
//       The single off switch (US-17). `enabled: false` performs NO config
//       injection at all -- no pool model rewriting, no agent injection, no
//       command injection, no instruction injection -- and returns hooks that do
//       nothing. It never throws, and it short-circuits before any factory runs,
//       so no reaper timer is armed and no ~/.config/lacode directory is created.
//
//     models?: { slots: Array<{ model: string; weight?: number }> }
//       An inline slot list, the highest-priority pool source. Any model id is
//       accepted, free or paid (US-7); only structure is validated.
//
//     selfUpdate?: boolean
//       The automatic update check (US-27). Absent or true = check at most once
//       per ~6h and reinstall a newer release in the background (applied on the
//       next start). `false` disables it; `LACODE_NO_SELFUPDATE=1` does the same
//       from the environment.
//
//     feedbackHint?: boolean
//       The one-time, local feedback note on the first interactive start.
//       Absent or true = show at most once; `false` or
//       `LACODE_NO_FEEDBACK_HINT=1` disables it. It makes no network request and
//       writes only ~/.local/share/opencode/lacode/feedback.json.
//
//     omniroute?: object
//       Optional OmniRoute (local OpenAI-compatible gateway) integration. Absent
//       or `{ enabled: false }` changes nothing. When `enabled: true`, lacode
//       health-checks the gateway and registers a `provider.omniroute` entry
//       pointing at it. See README.md § Configuring OmniRoute for the fields.
//
//     reapMs?: number        reaper interval, default 30s
//     id?: string            process identity for the claim files (tests)
//     dir?: string           claim directory (tests)
//     modelsFile?: string    an explicit slot file, short-circuits the chain
//
// ---------------------------------------------------------------------------
// POOL PRESET RESOLUTION CHAIN, in priority order
// ---------------------------------------------------------------------------
//
//   1. options.models                        ["@lawaty/lacode", { models }]
//   2. ~/.config/lacode/pool.json            created (empty parent) at startup
//   3. presets/free-tier.json                bundled with the package
//   ...and, failing all three, a built-in fallback so routing always works.
//
// Missing, unreadable or structurally broken falls through silently to the next
// link and logs a warning; nothing here ever throws into opencode. The bundled
// preset happens to be built from free models, but no part of the pool inspects
// what a model costs: cost is the user's decision. See presets/README.md and the
// header of src/lib/pool.ts.
//
// ---------------------------------------------------------------------------
// MERGE-WITHOUT-CLOBBER (US-16)
// ---------------------------------------------------------------------------
//
// Every agent, command and instruction this plugin adds is added ONLY when the
// key is absent from the user's config. A user-defined agent is never
// overwritten, patched, or partially merged. Skips are counted and logged once,
// not warned about one by one.
//
// Ordering inside the config hook is load-bearing: agents go in FIRST so the pool
// has variant agents to bind models to; OmniRoute registers `provider.omniroute`
// before the pool so a pool slot naming an `omniroute/...` model resolves (and the
// pool never warns "not configured"); and the pool binds LAST because binding
// writes into exactly the objects the agent injection just created.

import type { Hooks, Plugin, PluginInput, PluginOptions } from "@opencode-ai/plugin"
import { applyAgents, buildAgentSet } from "./agents.ts"
import { applyCommands } from "./commands.ts"
import { readModes } from "./lib/modes.ts"
import { PACKAGE_ROOT } from "./lib/package-root.ts"
import { resolveModels } from "./lib/pool.ts"
import { applyPromptCritique } from "./lib/prompt-critique.ts"
import { configureReporter, report, reportError } from "./lib/reporter.ts"
import { readInstalledVersion } from "./lib/selfupdate.ts"
import { applyYoloPermissions } from "./lib/yolo-permissions.ts"
import { agentPoolHooks } from "./plugins/agent-pool.ts"
import { contextAutoUpdateHooks } from "./plugins/context-autoupdate.ts"
import { feedbackHooks } from "./plugins/feedback.ts"
import { imagePasteHooks } from "./plugins/image-paste.ts"
import { modesHooks } from "./plugins/modes.ts"
import { scrubSlotNames } from "./lib/prompt-guard.ts"
import { notifyHooks } from "./plugins/notify.ts"
import { omniRouteHooks } from "./plugins/omniroute.ts"
import { providerCompatHooks } from "./plugins/provider-compat.ts"
import { selfUpdateHooks } from "./plugins/selfupdate.ts"
import { timelineHooks } from "./plugins/timeline.ts"
import { timerMigrationHooks } from "./plugins/timer-migration.ts"

export type LacodeOptions = {
  enabled?: boolean
  models?: unknown
  /** Per-slot reset-notification provider default: "all", "none", or provider ids. Absent = built-in defaults. */
  notifyProviders?: string[] | "all" | "none"
  /** Paid opencode-go last resort: cents per paid slot per rolling hour. Default 0 (opt-in); true = 5. */
  paidReserve?: number | boolean
  omniroute?: unknown
  reapMs?: number
  id?: string
  dir?: string
  modelsFile?: string
  selfUpdate?: boolean
  feedbackHint?: boolean
  promptCritique?: boolean
  yolo?: boolean
  timeline?: { enabled?: boolean; intervalMs?: number; maxEntries?: number; retryMs?: number; maxBackoffMs?: number } | false
  contextAutoUpdate?: boolean
  [key: string]: unknown
}

/** Hooks that do nothing at all. Used by the `enabled: false` off switch. */
const inertHooks: Hooks = {
  config: async () => {},
  event: async () => {},
  dispose: async () => {},
  "chat.message": async () => {},
}

// Test/diagnostics handle for the factory-internal pool tools; never registered
// with opencode as tools, so no agent/model can see or call them.
const POOL_INTERNAL_TOOLS = Symbol.for("lacode.pool.internalTools")

let promptDriftWarned = false

const LaCode = (async (input: PluginInput, options?: PluginOptions) => {
  const opts = (options ?? {}) as LacodeOptions

  if (opts.enabled === false) return inertHooks

  // Merge-only: the TUI plugin's later configureReporter call (which wires
  // api.ui.toast) adds its sinks without removing these.
  configureReporter({
    appLog: (body) => input.client.app.log({ body }),
    showToast: (body) => input.client.tui?.showToast?.({ body }),
  })

  const log = (level: "debug" | "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) =>
    input.client.app.log({ body: { service: "lacode", level, message, extra } }).catch(() => {})

  const warnPromptDrift = async () => {
    if (promptDriftWarned) return
    promptDriftWarned = true
    await log("warn", "a system prompt named a pool slot variant; stripped it before the model saw it. Remove the literal from the prompt source.")
  }

  // WHY THIS LINE EXISTS: nothing in this plugin hot-reloads -- an opencode
  // process keeps the code it started with -- so this line's own timestamp IS
  // the moment that process loaded the plugin. Comparing that timestamp with
  // the build time is what tells you a process is running a stale build, and
  // the version says which build that is. A plugin that logs no version leaves
  // the log unable to answer either question.
  let version: string | undefined
  try {
    version = readInstalledVersion(PACKAGE_ROOT)
  } catch {
    version = undefined
  }
  await log("info", version ? `lacode ${version} started` : "lacode started")

  // Everything below can reject -- a factory that arms a timer, a config hook
  // that reads a file -- and a rejected plugin stops opencode from starting. So
  // each piece is isolated and a failure costs one feature, not the process.
  const settled = async <T>(label: string, make: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await make()
    } catch (error) {
      report("plugin.factory", `${label} failed to start: ${String(error)}`, { level: "error", error, detail: { label } })
      return undefined
    }
  }

  // Resolve the slot table once here so the injected agent set carries exactly the
  // variants the pool will route to. The pool re-binds against the live table and
  // creates any variant added by a later reload.
  const resolvedSlots = resolveModels({ models: opts.models, modelsFile: opts.modelsFile, notifyProviders: opts.notifyProviders }).slots
  const agentSet = buildAgentSet(resolvedSlots.length, {
    paidReserve: true,
    paidSlotCount: resolvedSlots.filter((slot) => slot.lastResort).length,
  })
  const pool = (await settled("agent-pool", () => agentPoolHooks(input, options))) ?? inertHooks
  const autoupdate = opts.contextAutoUpdate === false
    ? inertHooks
    : (await settled("context-autoupdate", () => contextAutoUpdateHooks(input, options))) ?? inertHooks
  const notifier = (await settled("notify", () => notifyHooks(input, options))) ?? inertHooks
  const selfupdate = (await settled("self-update", () => selfUpdateHooks(input, options))) ?? inertHooks
  void timerMigrationHooks(input, options)
  const feedback = (await settled("feedback", () => feedbackHooks(input, options))) ?? inertHooks
  const omniroute = (await settled("omniroute", () => omniRouteHooks(input, options))) ?? inertHooks
  // Load-time, not per-request: the fetch swap must be in place before the first
  // provider call, so it runs with the other factories rather than from a hook.
  const compat = (await settled("provider-compat", () => providerCompatHooks(input))) ?? inertHooks
  const timeline = (await settled("timeline", () => timelineHooks(input, options))) ?? inertHooks
  const modes = (await settled("modes", () => modesHooks(input, options))) ?? inertHooks
  const imagepaste = (await settled("image-paste", () => imagePasteHooks(input, options))) ?? inertHooks

  // Order is the whole design: the pool must see variant agents that already
  // exist, and the agent set must exist before the pool writes models into it.
  const config = async (cfg: Parameters<NonNullable<Hooks["config"]>>[0]) => {
    try {
      const injected = applyAgents(cfg as Record<string, unknown>, agentSet)
      if (injected.added.length > 0) {
        await log("info", `agents: added ${injected.added.length}, kept ${injected.kept.length} already defined by the user`)
      }
      const critiqued = applyPromptCritique(cfg as Record<string, unknown>, opts.promptCritique === true)
      if (critiqued.length > 0) {
        await log("info", `prompt-critique: prefixed ${critiqued.join(", ")}`)
      }
      if (readModes({ yolo: opts.yolo }).yolo) {
        const relaxed = applyYoloPermissions(cfg as Record<string, unknown>)
        if (relaxed) await log("info", "yolo: relaxed permission rules to allow")
      }
      const cmds = applyCommands(cfg as Record<string, unknown>)
      if (cmds.added.length > 0) {
        await log("info", `commands: added ${cmds.added.join(", ")}; kept ${cmds.kept.join(", ") || "none"} already defined`)
      }
      // OmniRoute runs BEFORE the pool so it can register `provider.omniroute`
      // first: a pool slot naming an `omniroute/...` model then resolves, and the
      // pool never warns the provider is "not configured". OmniRoute writes the
      // pool NOTHING -- it only makes the gateway's models addressable; the user
      // lists whatever they want in pool.txt like any other model. It touches no
      // agent, so the pool still binds LAST, and it is a no-op when off.
      await omniroute.config?.(cfg)
      await pool.config?.(cfg)
    } catch (error) {
      report("config.hook", `config hook failed: ${String(error)}`, { level: "error", error })
    }
  }

  const fanoutEvent = async (
    name: string,
    run: ((payload: Parameters<NonNullable<Hooks["event"]>>[0]) => Promise<void> | void) | undefined,
    payload: Parameters<NonNullable<Hooks["event"]>>[0],
  ) => {
    try {
      await run?.(payload)
    } catch (error) {
      report("event.handler", `event handler failed: ${name}`, { level: "error", error, detail: { handler: name, event: payload.type } })
    }
  }

  const event = async (payload: Parameters<NonNullable<Hooks["event"]>>[0]) => {
    await Promise.all([
      fanoutEvent("pool", pool.event, payload),
      fanoutEvent("autoupdate", autoupdate.event, payload),
      fanoutEvent("notifier", notifier.event, payload),
      fanoutEvent("timeline", timeline.event, payload),
      fanoutEvent("modes", modes.event, payload),
    ])
  }

  const exposed = {
    config,
    event,
    // Pool routing hooks stay private to the plugin. The spawner only gets the
    // bare `explore` / `implement` agents; no pool status or recheck tool is
    // registered in opencode's public tool registry.
    "tool.execute.before": pool["tool.execute.before"],
    "experimental.chat.messages.transform": pool["experimental.chat.messages.transform"],
    "chat.params": pool["chat.params"],
    "chat.message": pool["chat.message"],
    "tool.execute.after": pool["tool.execute.after"],
    tool: { ...(timeline.tool ?? {}) },
    "permission.ask": modes["permission.ask"],
    // image-paste is inert when disabled; only forward the key when it has a handler.
    ...(imagepaste["command.execute.before"]
      ? { "command.execute.before": imagepaste["command.execute.before"] }
      : {}),
    dispose: async () => {
      await pool.dispose?.()
      await autoupdate.dispose?.()
      await notifier.dispose?.()
      await selfupdate.dispose?.()
      await feedback.dispose?.()
      await omniroute.dispose?.()
      await compat.dispose?.()
      await timeline.dispose?.()
      await modes.dispose?.()
    },
    "experimental.chat.system.transform": async (input, output) => {
      if (!Array.isArray(output?.system)) return
      let changed = false
      for (let i = 0; i < output.system.length; i++) {
        const text = output.system[i]
        if (typeof text !== "string") continue
        const scrubbed = scrubSlotNames(text)
        if (scrubbed !== text) {
          output.system[i] = scrubbed
          changed = true
        }
      }
      if (changed) {
        await warnPromptDrift()
      }
      try {
        await modes["experimental.chat.system.transform"]?.(input, output)
      } catch (error) {
        await log("error", `modes system prompt failed: ${String(error)}`)
      }
    },
  } satisfies Hooks
  // Internal-only reference for the test harness and host diagnostics; not a
  // tool registration, so no agent/model can see or call pool_status/pool_recheck.
  Object.defineProperty(exposed, POOL_INTERNAL_TOOLS, { value: pool.tool ?? {}, enumerable: false })
  return exposed
}) satisfies Plugin

export default LaCode
