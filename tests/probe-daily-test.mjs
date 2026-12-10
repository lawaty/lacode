// Focused tests for daily-quota handling in probe.ts.
// Run with: node tests/probe-daily-test.mjs
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const PRESET = join(HERE, "..", "presets", "free-tier.json")

const pool = await import(join(HERE, "..", "src", "lib", "pool.ts"))
const probe = await import(join(HERE, "..", "src", "lib", "probe.ts"))
const SLOTS = JSON.parse(readFileSync(PRESET, "utf8")).slots.map((s, i) => ({ ...s, index: i + 1 }))
const SLOT_MODELS = SLOTS.map((s) => s.model)

const logs = []
const client = { app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) }, tui: { showToast: async () => {} } }
const realFetch = globalThis.fetch
globalThis.fetch = async () => new Response("true", { status: 200 })

let failures = 0
const assert = (cond, msg) => { if (!cond) { console.error("FAIL:", msg); failures++ } }

const made = []
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "probe-daily-")); made.push(dir); return dir }

const stubClient = (answers) => {
  const calls = { created: [], prompts: [], aborted: [], deleted: [] }
  let n = 0
  return {
    calls,
    session: {
      create: async (o) => { calls.created.push(o?.body?.title ?? ""); return { data: { id: `probe-${++n}` } } },
      prompt: async (o) => {
        const { providerID, modelID } = o?.body?.model ?? {}
        const model = `${providerID}/${modelID}`
        calls.prompts.push({ model })
        const answer = answers[model]
        if (typeof answer === "function") return { data: { info: await answer() } }
        if (answer === "hang") return new Promise(() => {})
        return { data: { info: { error: { name: "ProviderError", data: { message: String(answer ?? "Rate limit exceeded") } } } } }
      },
      abort: async (o) => void calls.aborted.push(o?.path?.id),
      delete: async (o) => void calls.deleted.push(o?.path?.id),
    },
  }
}

const DAILY_REASON = "used the 10,000 neurons daily limit"

// Case 1: probeCooling skips a daily record with future until.
{
  const dir = scratch()
  const model = SLOT_MODELS[0]
  const s = pool.state({ id: "pd-skip", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const now = Date.now()
  pool.recordStrike(s, model, DAILY_REASON) // daily
  const before = pool.readLimits(s).get(model)
  assert(before?.daily === true, "record must be daily")
  assert(before?.until > now, "daily until must be future")

  const stub = stubClient({ [model]: "Rate limit exceeded" })
  const report = await probe.probeCooling(stub, { state: s, directory: "/tmp", models: [model] })
  assert(report.outcomes.length === 0, `daily record must not be probed, got ${report.outcomes.length}`)
  assert(stub.calls.prompts.length === 0, "no probe request for daily record")
  const after = pool.readLimits(s).get(model)
  assert(after?.until === before.until, "daily until preserved")
  assert(after?.cause === "daily-quota", "daily cause preserved")
  assert(after?.daily === true, "daily flag preserved")
}

// Case 2: generic rate-limit cooldown still selected (regression).
{
  const dir = scratch()
  const model = SLOT_MODELS[1]
  const s = pool.state({ id: "pd-generic", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  pool.recordStrike(s, model, "rate limit exceeded", 10 * 60 * 1000)
  const before = pool.readLimits(s).get(model)
  assert(before?.daily !== true, "generic record must not be daily")

  const stub = stubClient({ [model]: "Rate limit exceeded" })
  const report = await probe.probeCooling(stub, { state: s, directory: "/tmp", models: [model] })
  assert(report.outcomes.length === 1, `generic cooldown must be probed, got ${report.outcomes.length}`)
  assert(stub.calls.prompts.length === 1, "one probe request for generic cooldown")
}

// Case 3: manual probe failure on daily record preserves daily fields.
{
  const dir = scratch()
  const model = SLOT_MODELS[2]
  const s = pool.state({ id: "pd-manual", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  pool.recordStrike(s, model, DAILY_REASON)
  const before = pool.readLimits(s).get(model)
  assert(before?.daily === true, "record must be daily")

  const stub = stubClient({ [model]: "Rate limit exceeded" })
  const report = await probe.probeModels(stub, { state: s, directory: "/tmp", models: [model] })
  assert(report.outcomes.length === 1, "one outcome expected")
  const after = pool.readLimits(s).get(model)
  assert(after?.until === before.until, `daily until must not be shortened: ${before.until} -> ${after?.until}`)
  assert(after?.cause === "daily-quota", `daily cause preserved, got ${after?.cause}`)
  assert(after?.daily === true, "daily flag preserved")
  // The equality check above already proves the daily until was not shortened to
  // the 15-minute fallback. Do not also assert a minimum distance: within 15
  // minutes of the UTC daily reset that distance is legitimately short, which
  // made this test time-of-day flaky (it failed at 23:54 UTC).
  assert(after.until === before.until, "daily until preserved verbatim")
}

// Case 4: manual probe success on daily record clears cooldown.
{
  const dir = scratch()
  const model = SLOT_MODELS[3]
  const { provider, id: modelID } = pool.splitModel(model)
  const s = pool.state({ id: "pd-clear", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  pool.recordStrike(s, model, DAILY_REASON)
  assert(pool.readLimits(s).get(model)?.daily === true, "record must be daily")

  const stub = stubClient({ [model]: async () => ({ role: "assistant", providerID: provider, modelID }) })
  const report = await probe.probeModels(stub, { state: s, directory: "/tmp", models: [model] })
  assert(report.cleared.includes(model), "daily record cleared on success")
  assert(pool.readLimits(s).size === 0 || !pool.readLimits(s).has(model), "cooldown gone after success")
}

for (const dir of made) rmSync(dir, { recursive: true, force: true })
globalThis.fetch = realFetch
if (failures === 0) console.log("\nALL PROBE DAILY CHECKS PASSED")
else { console.error(`\n${failures} FAILURE(S)`); process.exit(1) }
