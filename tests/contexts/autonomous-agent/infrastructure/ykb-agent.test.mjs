import test from "node:test"
import assert from "node:assert/strict"
import { createYkbAgentDefinition } from "../../../../src/contexts/autonomous-agent/infrastructure/opencode/ykb-agent.ts"

test("YKB is a model-agnostic primary agent with explicit autonomous safety boundaries", () => {
  const agent = createYkbAgentDefinition()
  assert.equal(agent.mode, "primary")
  assert.equal(agent.model, undefined)
  assert.match(agent.prompt, /never ask the user/i)
  assert.match(agent.prompt, /LaCode handles pre-handoff candidate failover/i)
  assert.match(agent.prompt, /Never claim a test, build, or runtime check passed/i)
})
