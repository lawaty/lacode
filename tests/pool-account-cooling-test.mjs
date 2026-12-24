// Account-wide cooling for cloudflare-workers-ai quota exhaustion.
// Run: node tests/pool-account-cooling-test.mjs
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { shippedConfig } from "./fixtures/config.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, "..", "src", "plugins", "agent-pool.ts")

let failures = 0
const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL:", msg)
    failures++
  }
}

const made = []
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-acct-"))
  made.push(dir)
  return dir
}

const REAL = Date.now()
let clock = 0
Date.now = () => REAL + clock

import * as pool from "../src/lib/pool.ts"

const { agentPoolHooks: AgentPool } = await import(PLUGIN)

const MODELS =
  "cloudflare-workers-ai/model-a 1\ncloudflare-workers-ai/model-b 1\n" +
  "opencode/big-pickle 1\nopencode/second 1\nopencode-go/one 1\nopencode-go/two 1\n"

// Helper to read cooling entries
const readLimits = (dir, id) => {
  const s = pool.state({ id, dir, modelsFile: join(dir, "models.txt") })
  return pool.readLimits(s)
}

// Scenario A: message.updated daily/quota error on one cloudflare model
{
  clock = 0
  const dir = scratch()
  const modelsFile = join(dir, "models.txt")
  writeFileSync(modelsFile, MODELS)
  const client = { app: { log: async () => {} } }
  const cfg = shippedConfig()
  const hooks = await AgentPool({ client, serverUrl: new URL("http://127.0.0.1:59999") }, { id: "acct-a", dir, modelsFile })
  await hooks.config(cfg)

  const model = "cloudflare-workers-ai/model-a"
  await hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: {
          role: "assistant",
          providerID: "cloudflare-workers-ai",
          modelID: "model-a",
          error: { name: "APIError", data: { statusCode: 429, message: "daily neurons limit exceeded. Resets in 5h" } },
        },
      },
    },
  })

  const limits = readLimits(dir, "acct-a")
  const a = limits.get("cloudflare-workers-ai/model-a")
  const b = limits.get("cloudflare-workers-ai/model-b")
  const c = limits.get("opencode/big-pickle")
  assert(a !== undefined, "failing cloudflare model must be cooled")
  assert(b !== undefined, "other cloudflare model must be cooled (account-wide)")
  assert(c === undefined, "non-cloudflare model must not be cooled by provider-wide path")
  assert(a.until === b.until, `all cloudflare slots must share until: ${a.until} vs ${b.until}`)
  assert(a.until > Date.now() + 60 * 60 * 1000 || a.until > Date.now(), "until must be future")
  // failing model's until should not be 15m fallback
  assert(a.until - Date.now() > 15 * 60 * 1000, `until too short (15m fallback?): ${a.until - Date.now()}ms`)
  // the daily text also states a 5h reset; that exact window must win
  assert(Math.abs(a.until - Date.now() - 5 * 60 * 60 * 1000) < 60_000, `daily stated 5h must be honoured, got ${(a.until - Date.now()) / 3600000}h`)
  // cause daily/quota
  assert(a.cause === "daily-quota" || a.cause === "quota" || pool.isQuotaReason(a.reason), `cause must be quota/daily, got ${a.cause} ${a.reason}`)
  assert(b.cause === "daily-quota" || b.cause === "quota" || pool.isQuotaReason(b.reason), `cause must be quota/daily, got ${b.cause} ${b.reason}`)
  assert(a.strikes === 1, `the failing model must be struck once, got ${a.strikes}`)
  assert(b.strikes === 1, `the provider sibling must be struck once, got ${b.strikes}`)
  await hooks.dispose?.()
}

// Scenario B: session.error daily/quota error on one cloudflare model
{
  clock = 0
  const dir = scratch()
  const modelsFile = join(dir, "models.txt")
  writeFileSync(modelsFile, MODELS)
  const client = { app: { log: async () => {} } }
  const cfg = shippedConfig()
  const hooks = await AgentPool({ client, serverUrl: new URL("http://127.0.0.1:59999") }, { id: "acct-b", dir, modelsFile })
  await hooks.config(cfg)

  // spawn to bind a claim
  const out = { args: { subagent_type: "explore", prompt: "x" } }
  await hooks["tool.execute.before"]({ tool: "task", sessionID: "parent", callID: "c1" }, out)
  const variant = out.args.subagent_type
  // bind child session
  await hooks.event({ event: { type: "session.created", properties: { info: { id: "child-b", parentID: "parent" } } } })

  await hooks.event({
    event: {
      type: "session.error",
      properties: {
        sessionID: "child-b",
        error: { data: { statusCode: 429, message: "Rate limit exceeded. Resets in 5h" } },
      },
    },
  })

  const limits = readLimits(dir, "acct-b")
  // find which cloudflare model was claimed
  // The spawned variant maps to a slot; check all cloudflare slots cooled
  const a = limits.get("cloudflare-workers-ai/model-a")
  const b = limits.get("cloudflare-workers-ai/model-b")
  // At least the claimed cloudflare model + account-wide other cloudflare model should be cooled
  // Determine if any cloudflare cooled
  const cloudflareCooled = ["cloudflare-workers-ai/model-a", "cloudflare-workers-ai/model-b"].filter((m) => limits.has(m))
  assert(cloudflareCooled.length === 2, `both cloudflare slots must be cooled, got ${cloudflareCooled.join(",")}`)
  const nonCf = limits.get("opencode/big-pickle")
  assert(nonCf === undefined, "non-cloudflare model must not be cooled by provider-wide path")
  // same until
  const u1 = limits.get(cloudflareCooled[0]).until
  const u2 = limits.get(cloudflareCooled[1]).until
  assert(u1 === u2, `cloudflare slots must share until: ${u1} vs ${u2}`)
  // not 15m fallback (5h reset)
  assert(u1 - Date.now() > 4 * 60 * 60 * 1000, `until should be ~5h, got ${u1 - Date.now()}ms`)
  assert(limits.get(cloudflareCooled[0]).strikes === 1, "the failing model must be struck once")
  assert(limits.get(cloudflareCooled[1]).strikes === 1, "the provider sibling must be struck once")
  await hooks.dispose?.()
}

// Scenario C: a shared provider cools every slot; a per-model provider does not.
{
  clock = 0
  const dir = scratch()
  const modelsFile = join(dir, "models.txt")
  writeFileSync(modelsFile, MODELS)
  const client = { app: { log: async () => {} } }
  const hooks = await AgentPool({ client, serverUrl: new URL("http://127.0.0.1:59999") }, { id: "acct-c", dir, modelsFile })
  await hooks.config(shippedConfig())

  await hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: {
          role: "assistant",
          providerID: "opencode",
          modelID: "big-pickle",
          error: { name: "APIError", data: { statusCode: 429, message: "daily quota exceeded. Resets in 5h" } },
        },
      },
    },
  })
  let limits = readLimits(dir, "acct-c")
  assert(limits.get("opencode/big-pickle") !== undefined, "the failing shared-provider slot must cool")
  assert(limits.get("opencode/second") !== undefined, "a shared provider quota must cool every slot on the provider")

  await hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: {
          role: "assistant",
          providerID: "opencode-go",
          modelID: "one",
          error: { name: "APIError", data: { statusCode: 429, message: "daily quota exceeded. Resets in 5h" } },
        },
      },
    },
  })
  limits = readLimits(dir, "acct-c")
  assert(limits.get("opencode-go/one") !== undefined, "the failing per-model provider slot must cool")
  assert(limits.get("opencode-go/two") === undefined, "a sibling on a per-model provider must stay routable")
  await hooks.dispose?.()
}

// Scenario D: an agent-protocol rejection is a long, recorded hard failure.
{
  clock = 0
  const dir = scratch()
  const modelsFile = join(dir, "models.txt")
  writeFileSync(modelsFile, MODELS)
  const client = { app: { log: async () => {} } }
  const hooks = await AgentPool({ client, serverUrl: new URL("http://127.0.0.1:59999") }, { id: "acct-d", dir, modelsFile })
  await hooks.config(shippedConfig())

  const out = { args: { subagent_type: "explore", prompt: "x" } }
  await hooks["tool.execute.before"]({ tool: "task", sessionID: "parent", callID: "p1" }, out)
  await hooks.event({ event: { type: "session.created", properties: { info: { id: "child-d", parentID: "parent" } } } })
  await hooks.event({
    event: {
      type: "session.error",
      properties: {
        sessionID: "child-d",
        error: { name: "APIError", data: { statusCode: 400, message: "Requests ending with a model turn are not supported." } },
      },
    },
  })

  const limits = readLimits(dir, "acct-d")
  const protocol = [...limits.values()].filter((record) => record.reason === "protocol-incompatible")
  assert(protocol.length === 1, `one protocol-incompatible record expected, got ${protocol.map((record) => record.reason).join(",")}`)
  assert(protocol[0].until - Date.now() > 6 * 24 * 60 * 60 * 1000, "a protocol rejection must be benched for about a week")
  const failures = readFileSync(join(dir, "failures.jsonl"), "utf8")
  assert(failures.includes("protocol-incompatible") || failures.includes("model turn"), "the failure log must carry the protocol reason")
  await hooks.dispose?.()
}

// Scenario E: openrouter's :free models share one account-wide window, so a
// plain 429 on one must bench its siblings instead of routing the next spawn
// into the same wall; opencode-go stays per-model.
{
  clock = 0
  const dir = scratch()
  const modelsFile = join(dir, "models.txt")
  writeFileSync(
    modelsFile,
    "openrouter/free-a 1\nopenrouter/free-b 1\nconsole-openrouter/alias-a 1\nconsole-openrouter/alias-b 1\n",
  )
  const client = { app: { log: async () => {} } }
  const hooks = await AgentPool({ client, serverUrl: new URL("http://127.0.0.1:59999") }, { id: "acct-e", dir, modelsFile })
  await hooks.config(shippedConfig())

  await hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: {
          role: "assistant",
          providerID: "openrouter",
          modelID: "free-a",
          error: { name: "APIError", data: { statusCode: 429, message: "Rate limit exceeded" } },
        },
      },
    },
  })
  let limits = readLimits(dir, "acct-e")
  assert(limits.get("openrouter/free-a") !== undefined, "the failing openrouter slot must cool")
  assert(limits.get("openrouter/free-b") !== undefined, "openrouter siblings share the free window and must cool")
  assert(limits.get("opencode-go/one") === undefined, "openrouter cooling must not touch another provider")
  assert(limits.get("console-openrouter/alias-a") === undefined, "console-openrouter is a separate credential")

  await hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: {
          role: "assistant",
          providerID: "console-openrouter",
          modelID: "alias-a",
          error: { name: "APIError", data: { statusCode: 429, message: "Rate limit exceeded" } },
        },
      },
    },
  })
  limits = readLimits(dir, "acct-e")
  assert(limits.get("console-openrouter/alias-a") !== undefined, "the failing console-openrouter slot must cool")
  assert(limits.get("console-openrouter/alias-b") !== undefined, "console-openrouter siblings share their window too")
  await hooks.dispose?.()
}

Date.now = REAL
for (const d of made) rmSync(d, { recursive: true, force: true })
if (failures === 0) console.log("\nALL ACCOUNT-COOLING CHECKS PASSED")
else {
  console.error(`\n${failures} FAILURE(S)`)
  process.exit(1)
}
