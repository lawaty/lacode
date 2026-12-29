import assert from "node:assert/strict"
import { test } from "node:test"
import { createPoolCommand } from "../../../../../src/contexts/model-capacity/infrastructure/opencode/pool-command.ts"

test("pool command delegates to the authoritative pool status tool", () => {
  const command = createPoolCommand()
  assert.match(command.template, /lacode_pool_status/)
  assert.match(command.template, /cooldown/)
  assert.match(command.description, /live/)
})
