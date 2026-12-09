// Focused tests for quota-cooldown no-downgrade guard in probe.ts.
// Run with: node tests/probe-quota-test.mjs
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
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "probe-quota-")); made.push(dir); return dir }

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

// Case 1: quota record (cause "quota", 5h usage limit) preserved after failed probe.
{
  const dir = scratch()
  const model = SLOT_MODELS[0]
  const s = pool.state({ id: "pq-quota", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const now = Date.now()
  const FIVE_H = 5 * 60 * 60 * 1000
  pool.recordStrike(s, model, "usage limit reached", FIVE_H)
  const before = pool.readLimits(s).get(model)
  assert(before?.cause === "quota", `record cause must be quota, got ${before?.cause}`)
  assert(before?.until > now + 4 * 60 * 60 * 1000, "quota until must be ~5h")

  const stub = stubClient({ [model]: "hang" })
  const report = await probe.probeModels(stub, { state: s, directory: "/tmp", models: [model], timeoutMs: 50 })
  assert(report.outcomes.length === 1, "one outcome expected")
  const after = pool.readLimits(s).get(model)
  assert(after?.until === before.until, `quota until must not be shortened: ${before.until} -> ${after?.until}`)
  assert(after?.cause === before.cause, `quota cause preserved, got ${after?.cause}`)
  assert(after?.reason === before.reason, `quota reason preserved, got ${after?.reason}`)
  assert(after.until - Date.now() > 15 * 60 * 1000, "quota until not shortened to 15m")
}

// Case 2: generic transient record (cause "other", reason "no answer") NOT protected.
{
  const dir = scratch()
  const model = SLOT_MODELS[1]
  const s = pool.state({ id: "pq-generic", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const ONE_H = 60 * 60 * 1000
  pool.recordStrike(s, model, "no answer", ONE_H)
  const before = pool.readLimits(s).get(model)
  assert(before?.cause === "other", `generic cause must be other, got ${before?.cause}`)
  assert(before?.reason === "no answer", "generic reason must be no answer")

  const stub = stubClient({ [model]: "hang" })
  const report = await probe.probeModels(stub, { state: s, directory: "/tmp", models: [model], timeoutMs: 50 })
  assert(report.outcomes.length === 1, "one outcome expected")
  const after = pool.readLimits(s).get(model)
  assert(after?.until !== before.until, `generic until must be updated: ${before.until} -> ${after?.until}`)
  assert((after?.until ?? 0) < before.until, "generic until shortened")
}

// Case 3: daily-quota record remains preserved.
{
  const dir = scratch()
  const model = SLOT_MODELS[2]
  const DAILY_REASON = "used the 10,000 neurons daily limit"
  const s = pool.state({ id: "pq-daily", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  pool.recordStrike(s, model, DAILY_REASON)
  const before = pool.readLimits(s).get(model)
  assert(before?.cause === "daily-quota", "daily record cause")

  const stub = stubClient({ [model]: "hang" })
  const report = await probe.probeModels(stub, { state: s, directory: "/tmp", models: [model], timeoutMs: 50 })
  assert(report.outcomes.length === 1, "one outcome expected")
  const after = pool.readLimits(s).get(model)
  assert(after?.until === before.until, "daily until preserved")
  assert(after?.cause === "daily-quota", "daily cause preserved")
}

for (const dir of made) rmSync(dir, { recursive: true, force: true })
globalThis.fetch = realFetch
if (failures === 0) console.log("\nALL PROBE QUOTA CHECKS PASSED")
else { console.error(`\n${failures} FAILURE(S)`); process.exit(1) }
