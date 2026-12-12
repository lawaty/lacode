// Cross-protocol reasoning stripping (US-51).
//
// opencode refuses to replay `reasoning_details` from one model's protocol onto a
// different model (`provider_metadata` mismatch). The transform removes reasoning
// parts from assistant messages produced by a model other than the request
// target, while leaving the target model's own reasoning intact.
import { test } from "node:test"
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const { stripForeignReasoning, neutralizeInterleaved } = await import(join(HERE, "..", "src", "lib", "reasoning.ts"))

const user = (providerID, modelID) => ({
  info: { role: "user", model: { providerID, modelID } },
  parts: [{ type: "text", text: "go" }],
})
const assistant = (providerID, modelID, parts) => ({
  info: { role: "assistant", providerID, modelID },
  parts,
})

test("[US-51] reasoning from the target model is preserved", () => {
  const messages = [
    user("opencode", "target"),
    assistant("opencode", "target", [
      { type: "text", text: "ok" },
      { type: "reasoning", text: "thinking", metadata: { provider_metadata: { signature: "x" } } },
    ]),
  ]
  const removed = stripForeignReasoning(messages)
  assert.equal(removed, 0, "same-model reasoning is untouched")
  assert.equal(messages[1].parts.length, 2)
  assert.equal(messages[1].parts[1].type, "reasoning")
})

test("[US-51] reasoning from a foreign model is removed", () => {
  const messages = [
    {
      info: { role: "assistant", providerID: "opencode-go", modelID: "other", reasoning_details: { x: 1 } },
      parts: [
        { type: "reasoning", text: "think", metadata: { provider_metadata: { s: 1 } } },
        { type: "text", text: "keep", metadata: { provider_metadata: { s: 2 }, reasoning_details: { y: 2 } } },
      ],
    },
    user("opencode", "target"),
  ]
  const removed = stripForeignReasoning(messages)
  assert.ok(removed >= 3, `expected several fields removed, got ${removed}`)
  assert.equal("reasoning_details" in messages[0].info, false, "info reasoning_details is removed")
  assert.equal(messages[0].parts.length, 1, "the reasoning part is removed")
  assert.equal(messages[0].parts[0].type, "text")
  assert.equal("provider_metadata" in messages[0].parts[0].metadata, false)
  assert.equal("reasoning_details" in messages[0].parts[0].metadata, false)
})

test("[US-51] an unknown target strips foreign reasoning (safe default)", () => {
  const messages = [
    assistant("opencode-go", "other", [
      { type: "reasoning", text: "x" },
      { type: "text", text: "y" },
    ]),
  ]
  const removed = stripForeignReasoning(messages)
  assert.ok(removed >= 1)
  assert.equal(messages[0].parts.length, 1, "reasoning is dropped when the target is unknowable")
  assert.equal(messages[0].parts[0].type, "text")
})

test("[US-51] the last user message names the target model", () => {
  const messages = [
    user("opencode-go", "old"),
    assistant("opencode-go", "old", [{ type: "reasoning", text: "x" }]),
    user("opencode", "new"),
  ]
  stripForeignReasoning(messages)
  assert.equal(messages[1].parts.length, 0, "reasoning from the previous target is removed")
})

test("[US-51] pooled targets strip same-model reasoning too", () => {
  const messages = [
    user("opencode-go", "iceman-contributor-free"),
    assistant("opencode-go", "iceman-contributor-free", [
      { type: "reasoning", text: "think", metadata: { provider_metadata: { s: 1 } } },
      { type: "text", text: "keep" },
    ]),
  ]
  const removed = stripForeignReasoning(messages, (p, m) => p === "opencode-go" && m === "iceman-contributor-free")
  assert.ok(removed >= 1)
  assert.equal(messages[1].parts.length, 1)
  assert.equal(messages[1].parts[0].type, "text")
})

test("[US-51] non-pooled targets keep same-model reasoning", () => {
  const messages = [
    user("opencode", "target"),
    assistant("opencode", "target", [{ type: "reasoning", text: "x" }]),
  ]
  const removed = stripForeignReasoning(messages, () => false)
  assert.equal(removed, 0)
  assert.equal(messages[1].parts.length, 1)
})

test("[US-51] pooled predicate follows the last user target", () => {
  const messages = [
    user("opencode-go", "old"),
    assistant("opencode-go", "old", [{ type: "reasoning", text: "x" }]),
    user("opencode", "new"),
  ]
  stripForeignReasoning(messages, (p, m) => p === "opencode" && m === "new")
  assert.equal(messages[1].parts.length, 0)
})

test("[US-51] state.metadata provenance is stripped", () => {
  const messages = [
    user("opencode", "target"),
    assistant("opencode-go", "other", [
      { type: "text", text: "keep", state: { metadata: { provider_metadata: { s: 1 }, reasoning_details: { x: 1 } } } },
    ]),
  ]
  stripForeignReasoning(messages)
  assert.equal("provider_metadata" in messages[1].parts[0].state.metadata, false)
  assert.equal("reasoning_details" in messages[1].parts[0].state.metadata, false)
})

test("[US-51] neutralizeInterleaved disables reasoning_details emission", () => {
  const model = { capabilities: { interleaved: { field: "reasoning_details" } } }
  assert.equal(neutralizeInterleaved(model), "reasoning_details")
  assert.equal(model.capabilities.interleaved, false)
})

test("[US-51] neutralizeInterleaved leaves native reasoning_content alone", () => {
  const model = { capabilities: { interleaved: { field: "reasoning_content" } } }
  assert.equal(neutralizeInterleaved(model), undefined)
  assert.deepEqual(model.capabilities.interleaved, { field: "reasoning_content" })
})
