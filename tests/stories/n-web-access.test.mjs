import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ROOT, cleanupAll, stubInput } from "./_harness.mjs"

test.after(cleanupAll)

const LaCode = (await import(join(ROOT, "src", "index.ts"))).default
const { AGENTS, BROWSER_SOFT_RULE, COST_SOFT_RULE, TIME_BOX_CHILD_RULE, TIME_BOX_PARENT_RULE, buildAgentSet } = await import(join(ROOT, "src", "agents.ts"))

async function injected() {
  const stub = stubInput()
  const hooks = await LaCode(stub.input)
  const cfg = { agent: {} }
  await hooks.config(cfg)
  await hooks.dispose()
  return cfg
}

const WEB_AGENTS = ["build", "plan", "explore", "implement", "instructions"]

test("[US-44] build, plan, explore, implement, instructions grant webfetch and websearch", async () => {
  const cfg = await injected()
  for (const name of WEB_AGENTS) {
    const agent = cfg.agent[name]
    assert.ok(agent, `${name} must be injected`)
    assert.equal(agent.permission?.webfetch, "allow", `${name}.permission.webfetch must be allow`)
    assert.equal(agent.permission?.websearch, "allow", `${name}.permission.websearch must be allow`)
  }
})

test("[US-44] build prompt requires explicit per-request web permission and does not claim web is denied", async () => {
  const cfg = await injected()
  const prompt = String(cfg.agent.build?.prompt ?? "")
  assert.match(prompt, /webfetch/, "build prompt must name webfetch")
  assert.match(prompt, /websearch/, "build prompt must name websearch")
  assert.match(prompt, /explicitly grants?\s+permission\s+for\s+the\s+current\s+request/i, "build prompt must require explicit per-request permission")
  assert.doesNotMatch(prompt, /cannot fetch\s*\n?\s*or search the web\. Those tools are denied by configuration/i, "build prompt must not claim web is denied")
  assert.doesNotMatch(prompt, /cannot\s+fetch\s+or\s+search\s+the\s+web/i, "build prompt must not claim web cannot be used")
})

test("[US-44] .opencode/prompts/build.txt requires explicit per-request web permission", () => {
  const prompt = readFileSync(join(ROOT, ".opencode", "prompts", "build.txt"), "utf8")
  assert.match(prompt, /webfetch/, "build.txt must name webfetch")
  assert.match(prompt, /websearch/, "build.txt must name websearch")
  assert.match(prompt, /explicitly grants?\s+permission\s+for\s+the\s+current\s+request/i, "build.txt must require explicit per-request permission")
  assert.doesNotMatch(prompt, /cannot\s+fetch\s+or\s+search\s+the\s+web/i, "build.txt must not claim web is denied")
})

test("[US-44] every injected agent prompt carries the browser soft rule", async () => {
  const cfg = await injected()
  for (const [name, agent] of Object.entries(cfg.agent)) {
    assert.equal(typeof agent.prompt, "string", `${name} must have a prompt`)
    assert.ok(agent.prompt.includes(BROWSER_SOFT_RULE), `${name} must carry the browser soft rule`)
    assert.equal(agent.prompt.split(BROWSER_SOFT_RULE).length - 1, 1, `${name} must carry it exactly once`)
  }
})

test("[US-44] every injected agent prompt carries the cost soft rule", async () => {
  const cfg = await injected()
  for (const [name, agent] of Object.entries(cfg.agent)) {
    assert.equal(typeof agent.prompt, "string", `${name} must have a prompt`)
    assert.ok(agent.prompt.includes(COST_SOFT_RULE), `${name} must carry the cost soft rule`)
    assert.equal(agent.prompt.split(COST_SOFT_RULE).length - 1, 1, `${name} must carry it exactly once`)
  }
})

test("[US-44] appending the browser rule is idempotent and leaves AGENTS unchanged", () => {
  const before = AGENTS.build.prompt
  const first = buildAgentSet()
  const second = buildAgentSet()
  assert.equal(first.build.prompt, second.build.prompt, "repeated builds must not duplicate the rule")
  assert.ok(first.build.prompt.includes(BROWSER_SOFT_RULE))
  assert.equal(AGENTS.build.prompt, before, "the source AGENTS tree must not be mutated")
})

test("[US-44] appending the cost rule is idempotent, ordered after browser, and leaves AGENTS unchanged", () => {
  const before = AGENTS.build.prompt
  const first = buildAgentSet()
  const second = buildAgentSet()
  assert.equal(first.build.prompt, second.build.prompt, "repeated builds must not duplicate the rule")
  assert.ok(first.build.prompt.includes(COST_SOFT_RULE))
  assert.ok(first.build.prompt.indexOf(BROWSER_SOFT_RULE) < first.build.prompt.indexOf(COST_SOFT_RULE), "browser rule must come before cost rule")
  assert.equal(AGENTS.build.prompt, before, "the source AGENTS tree must not be mutated")
})

test("[US-44] .opencode/prompts/build.txt carries the browser soft rule", () => {
  const prompt = readFileSync(join(ROOT, ".opencode", "prompts", "build.txt"), "utf8")
  assert.match(prompt, /playwright_browser_\*/, "build.txt must name playwright_browser_*")
  assert.match(prompt, /explicitly grants?\s+permission\s+for\s+the\s+current\s+request/i, "build.txt must require explicit per-request permission")
})

test("[US-44] web access does not broaden read/glob/grep/list for root agents", async () => {
  const cfg = await injected()
  for (const name of ["build", "plan"]) {
    const agent = cfg.agent[name]
    assert.ok(agent, `${name} must be injected`)
    for (const tool of ["read", "glob", "grep", "list"]) {
      assert.equal(agent.permission?.[tool], "deny", `${name}.permission.${tool} must remain deny`)
    }
  }
})

test("[US-46] subagent prompts carry the child time-box rule; primary prompts carry the parent rule", async () => {
  const cfg = await injected()
  for (const name of ["build", "plan"]) {
    const prompt = cfg.agent[name]?.prompt
    assert.equal(typeof prompt, "string", `${name} must have a prompt`)
    assert.ok(prompt.includes(TIME_BOX_PARENT_RULE), `${name} must carry the parent time-box rule`)
    assert.ok(!prompt.includes(TIME_BOX_CHILD_RULE), `${name} must not carry the child time-box rule`)
  }
  const childNames = Object.keys(cfg.agent).filter((name) => /^(explore|implement|context)(-\d+|-paid2?)?$/.test(name))
  assert.ok(childNames.length >= 3, `expected base + pool variants, got ${childNames.join(", ")}`)
  for (const name of childNames) {
    const prompt = cfg.agent[name].prompt
    assert.ok(prompt.includes(TIME_BOX_CHILD_RULE), `${name} must carry the child time-box rule`)
    assert.ok(!prompt.includes(TIME_BOX_PARENT_RULE), `${name} must not carry the parent time-box rule`)
  }
})

test("[US-46] the time-box rule is idempotent, ordered after cost, and leaves AGENTS unchanged", () => {
  const before = AGENTS.build.prompt
  const first = buildAgentSet()
  const second = buildAgentSet()
  assert.equal(first.build.prompt, second.build.prompt, "repeated builds must not duplicate the rule")
  assert.equal(first.build.prompt.split(TIME_BOX_PARENT_RULE).length - 1, 1, "parent rule must appear exactly once")
  assert.ok(first.build.prompt.indexOf(COST_SOFT_RULE) < first.build.prompt.indexOf(TIME_BOX_PARENT_RULE), "time-box rule must come after cost")
  assert.equal(first["explore-1"].prompt.split(TIME_BOX_CHILD_RULE).length - 1, 1, "pool variant must carry the child rule exactly once")
  assert.equal(AGENTS.build.prompt, before, "the source AGENTS tree must not be mutated")
})
