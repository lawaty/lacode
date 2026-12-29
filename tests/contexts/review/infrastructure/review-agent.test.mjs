import test from "node:test"
import assert from "node:assert/strict"
import { createReviewAgentDefinition } from "../../../../src/contexts/review/infrastructure/opencode/review-agent.ts"

test("review agent preserves user-controlled staging and feature-by-feature gates", () => {
  const agent = createReviewAgentDefinition()
  assert.equal(agent.mode, "primary")
  assert.match(agent.prompt, /STOP for the user's approval/i)
  assert.match(agent.prompt, /Never run git add/i)
  assert.match(agent.prompt, /one feature at a time/i)
})
