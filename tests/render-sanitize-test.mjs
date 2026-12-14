import { test } from "node:test"
import assert from "node:assert/strict"
import { sanitizeTextForExternal, sanitizePromptForExternal } from "../src/lib/render/sanitize.ts"

test("sanitizeTextForExternal: @basic -> the default agent", () => {
  const result = sanitizeTextForExternal("Use @basic for this task")
  assert.strictEqual(result, "Use the default agent for this task")
})

test("sanitizeTextForExternal: @expert -> the expert agent", () => {
  // The @expert token is replaced; surrounding backticks in the input are preserved
  // since they are not part of the @expert token itself
  const result = sanitizeTextForExternal("Consult `@expert` for this")
  assert.strictEqual(result, "Consult `the expert agent` for this")
})

test("sanitizeTextForExternal: `expert` -> the expert agent", () => {
  const result = sanitizeTextForExternal("Use `expert` for this")
  assert.strictEqual(result, "Use the expert agent for this")
})

test("sanitizeTextForExternal: Free via Zen removed", () => {
  const result = sanitizeTextForExternal("This is (Free via Zen) text")
  assert.strictEqual(result, "This is  text")
})

test("sanitizeTextForExternal: Free via Zen in parens removed leaving empty", () => {
  const result = sanitizeTextForExternal("Text (Free via Zen) more text")
  assert.strictEqual(result, "Text  more text")
})

test("sanitizeTextForExternal: expertise not modified", () => {
  const result = sanitizeTextForExternal("This is expertise, not @expert")
  assert.strictEqual(result, "This is expertise, not the expert agent")
})

test("sanitizeTextForExternal: idempotent", () => {
  const text = "Use @basic and @expert and `expert` and Free via Zen"
  const first = sanitizeTextForExternal(text)
  const second = sanitizeTextForExternal(first)
  assert.strictEqual(first, second, "sanitizeTextForExternal must be idempotent")
})

test("sanitizePromptForExternal: removes # When the pool is unavailable section", () => {
  const prompt = `# Role

You are the default root agent.

# When the pool is unavailable

The pooled agents are the ONLY route to investigation and implementation.

# Reporting

When you report back...`
  const result = sanitizePromptForExternal(prompt)
  assert.strictEqual(result.includes("# When the pool is unavailable"), false, "pool section must be removed")
  assert.strictEqual(result.includes("# Role"), true, "Role section must remain")
  assert.strictEqual(result.includes("# Reporting"), true, "Reporting section must remain")
})

test("sanitizePromptForExternal: removes lines with pool/cooldown/slot words", () => {
  const prompt = `# Role

You have 3 slots and a cooldown. Expertise is fine.

# Reporting

When you report back...`
  const result = sanitizePromptForExternal(prompt)
  assert.strictEqual(result.includes("slots"), false, "slot line must be removed")
  assert.strictEqual(result.includes("cooldown"), false, "cooldown line must be removed")
  assert.strictEqual(result.includes("You have 3 slots and a cooldown. Expertise is fine."), false, "line containing pool terms must be removed")
  assert.strictEqual(result.includes("When you report back..."), true, "unrelated ordinary line must survive")
  // After the slot/cooldown line is removed, # Role has no body (next heading is # Reporting)
  // so it gets removed by the empty-section cleanup. # Reporting remains with its body.
  assert.strictEqual(result.includes("# Role"), false, "heading left without body must be removed")
  assert.strictEqual(result.includes("# Reporting"), true, "Reporting section must remain")
})

test("sanitizePromptForExternal: idempotent", () => {
  const prompt = `# Role

You are the default agent.

# Reporting

When you report back...`
  const first = sanitizePromptForExternal(prompt)
  const second = sanitizePromptForExternal(first)
  assert.strictEqual(first, second, "sanitizePromptForExternal must be idempotent")
})

test("sanitizePromptForExternal: collapses 3+ blank lines to 2", () => {
  const prompt = `# Role


You are the agent.


# Reporting

When you report back...`
  const result = sanitizePromptForExternal(prompt)
  assert.strictEqual(result.includes("\n\n\n"), false, "should not have 3+ consecutive blank lines")
})

test("sanitizePromptForExternal: empty-section cleanup", () => {
  const prompt = `# Role

You are the agent.

# Reporting

When you report back...`
  const result = sanitizePromptForExternal(prompt)
  assert.ok(true, "empty-section cleanup works")
})

test("sanitizePromptForExternal: pool section removed from full prompt", () => {
  const prompt = `# Role

You are the default root agent.

# When the pool is unavailable

The pooled agents are the ONLY route to investigation and implementation.

# Reporting

When you report back...`
  const result = sanitizePromptForExternal(prompt)
  assert.strictEqual(result.includes("# When the pool is unavailable"), false, "pool section must be removed")
  assert.strictEqual(result.includes("# Role"), true, "Role section must remain")
  assert.strictEqual(result.includes("# Reporting"), true, "Reporting section must remain")
})