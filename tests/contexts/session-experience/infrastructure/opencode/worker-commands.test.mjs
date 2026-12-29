import assert from "node:assert/strict"
import { test } from "node:test"
import { createWorkerCommands } from "../../../../../src/contexts/session-experience/infrastructure/opencode/worker-commands.ts"

test("worker commands use existing task IDs and prohibit replacement work", () => {
  const commands = createWorkerCommands()
  assert.match(commands.paused.template, /lacode_status/)
  assert.match(commands["lacode-pause"].template, /lacode_worker_control/)
  assert.match(commands["lacode-pause"].template, /\\$ARGUMENTS/)
  assert.match(commands["lacode-resume"].template, /Never create replacement work/)
  assert.match(commands["lacode-resume"].template, /\\$ARGUMENTS/)
})
