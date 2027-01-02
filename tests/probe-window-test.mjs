// Focused tests for the near-reset probe window in probe.ts.
// Run with: node tests/probe-window-test.mjs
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
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "probe-window-")); made.push(dir); return dir }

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

// Case 1: 5h quota record not selected.
{
  const dir = scratch()
  const model = SLOT_MODELS[0]
  const s = pool.state({ id: "pw-5h", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const now = Date.now()
  pool.recordStrike(s, model, "quota exceeded", undefined, undefined, now + 5 * 60 * 60 * 1000)
  const before = pool.readLimits(s).get(model)
  assert(before?.until > now, "record until future")

  const stub = stubClient({ [model]: "Rate limit exceeded" })
  const report = await probe.probeCooling(stub, { state: s, directory: "/tmp", models: [model], now: () => now })
  assert(report.outcomes.length === 0, `5h record must not be probed, got ${report.outcomes.length}`)
  assert(stub.calls.prompts.length === 0, "no probe request for 5h record")
}

// Case 2: 2h generic rate-limit record not selected.
{
  const dir = scratch()
  const model = SLOT_MODELS[1]
  const s = pool.state({ id: "pw-2h", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const now = Date.now()
  pool.recordStrike(s, model, "rate limit exceeded", undefined, "other", now + 2 * 60 * 60 * 1000)
  const before = pool.readLimits(s).get(model)
  assert(before?.until > now, "record until future")

  const stub = stubClient({ [model]: "Rate limit exceeded" })
  const report = await probe.probeCooling(stub, { state: s, directory: "/tmp", models: [model], now: () => now })
  assert(report.outcomes.length === 0, `2h record must not be probed, got ${report.outcomes.length}`)
  assert(stub.calls.prompts.length === 0, "no probe request for 2h record")
}

// Case 3: 10m record selected.
{
  const dir = scratch()
  const model = SLOT_MODELS[2]
  const s = pool.state({ id: "pw-10m", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const now = Date.now()
  pool.recordStrike(s, model, "rate limit exceeded", 10 * 60 * 1000)
  const before = pool.readLimits(s).get(model)
  assert(before?.until > now, "record until future")
  // ensure ~10m
  assert(before.until - now <= 15 * 60 * 1000, "record within window")

  const stub = stubClient({ [model]: "Rate limit exceeded" })
  const report = await probe.probeCooling(stub, { state: s, directory: "/tmp", models: [model], now: () => now })
  assert(report.outcomes.length === 1, `10m record must be probed, got ${report.outcomes.length}`)
  assert(stub.calls.prompts.length === 1, "one probe request for 10m record")
}

// Case 4: short generic no answer ~10m still selected (regression).
{
  const dir = scratch()
  const model = SLOT_MODELS[3]
  const s = pool.state({ id: "pw-noanswer", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const now = Date.now()
  pool.recordStrike(s, model, probe.REASON_UNRESPONSIVE, undefined, undefined, now + 10 * 60 * 1000)
  const before = pool.readLimits(s).get(model)
  assert(before?.until > now, "record until future")

  const stub = stubClient({ [model]: "Rate limit exceeded" })
  const report = await probe.probeCooling(stub, { state: s, directory: "/tmp", models: [model], now: () => now })
  assert(report.outcomes.length === 1, `no-answer record must be probed, got ${report.outcomes.length}`)
  assert(stub.calls.prompts.length === 1, "one probe request for no-answer record")
}

// Case 5: daily record inside the 15m window is still not selected (daily skip).
{
  const dir = scratch()
  const model = SLOT_MODELS[4 % SLOT_MODELS.length]
  const s = pool.state({ id: "pw-daily-10m", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const now = Date.now()
  pool.recordStrike(s, model, DAILY_REASON, undefined, undefined, now + 10 * 60 * 1000)
  const before = pool.readLimits(s).get(model)
  assert(before?.daily === true, "record must be daily")
  assert(before?.cause === "daily-quota", "record cause must be daily-quota")

  const stub = stubClient({ [model]: "Rate limit exceeded" })
  const report = await probe.probeCooling(stub, { state: s, directory: "/tmp", models: [model], now: () => now })
  assert(report.outcomes.length === 0, `daily 10m record must not be probed, got ${report.outcomes.length}`)
  assert(stub.calls.prompts.length === 0, "no probe request for daily 10m record")
}

// Case 6: daily record with a long window is also not selected.
{
  const dir = scratch()
  const model = SLOT_MODELS[5 % SLOT_MODELS.length]
  const s = pool.state({ id: "pw-daily-5h", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const now = Date.now()
  pool.recordStrike(s, model, DAILY_REASON, undefined, undefined, now + 5 * 60 * 60 * 1000)
  const before = pool.readLimits(s).get(model)
  assert(before?.daily === true, "record must be daily")

  const stub = stubClient({ [model]: "Rate limit exceeded" })
  const report = await probe.probeCooling(stub, { state: s, directory: "/tmp", models: [model], now: () => now })
  assert(report.outcomes.length === 0, `daily 5h record must not be probed, got ${report.outcomes.length}`)
  assert(stub.calls.prompts.length === 0, "no probe request for daily 5h record")
}

// Case 7: near-expiry non-daily quota record is re-armed on a confirmed limit probe.
{
  const dir = scratch()
  const model = SLOT_MODELS[6 % SLOT_MODELS.length]
  const s = pool.state({ id: "pw-quota-rearm", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const now = Date.now()
  pool.recordStrike(s, model, "usage limit reached", undefined, "quota", now + 10 * 60 * 1000)
  const before = pool.readLimits(s).get(model)
  assert(before?.cause === "quota", `record cause must be quota, got ${before?.cause}`)
  assert(before?.daily !== true, "record must not be daily")
  assert(before?.until === now + 10 * 60 * 1000, "precondition: 10m until")

  const stub = stubClient({ [model]: "Rate limit exceeded. Please try again later." })
  const report = await probe.probeCooling(stub, { state: s, directory: "/tmp", models: [model], now: () => now })
  assert(report.outcomes.length === 1, `quota 10m record must be probed, got ${report.outcomes.length}`)
  const after = pool.readLimits(s).get(model)
  assert((after?.until ?? 0) >= now + 15 * 60 * 1000, `quota until must be re-armed to >=15m, got ${((after?.until ?? 0) - now) / 1000}s`)
  assert((after?.until ?? 0) > (before?.until ?? 0), `quota until must be later than old: ${before?.until} -> ${after?.until}`)
  assert(after?.cause === "quota", `cause must remain quota, got ${after?.cause}`)
  assert(after?.strikes === 2, `strikes must increment to 2, got ${after?.strikes}`)
  assert(after?.daily !== true, "record must remain non-daily")
}

// Case 8: near-expiry non-daily quota record is NOT extended on a non-limit failure.
{
  const dir = scratch()
  const model = SLOT_MODELS[7 % SLOT_MODELS.length]
  const s = pool.state({ id: "pw-quota-nolimit", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const now = Date.now()
  pool.recordStrike(s, model, "usage limit reached", undefined, "quota", now + 10 * 60 * 1000)
  const before = pool.readLimits(s).get(model)
  assert(before?.cause === "quota", "record cause must be quota")

  const stub = stubClient({ [model]: "internal server error" })
  const report = await probe.probeCooling(stub, { state: s, directory: "/tmp", models: [model], now: () => now })
  assert(report.outcomes.length === 1, `quota 10m record must be probed, got ${report.outcomes.length}`)
  const after = pool.readLimits(s).get(model)
  assert(after?.until === before?.until, `non-limit failure must not extend window: ${before?.until} -> ${after?.until}`)
  assert(after?.cause === "quota", `cause must remain quota, got ${after?.cause}`)
  assert(after?.strikes === before?.strikes, `strikes must not change on non-limit failure: ${before?.strikes} -> ${after?.strikes}`)
}

for (const dir of made) rmSync(dir, { recursive: true, force: true })
globalThis.fetch = realFetch
if (failures === 0) console.log("\nALL PROBE WINDOW CHECKS PASSED")
else { console.error(`\n${failures} FAILURE(S)`); process.exit(1) }
