import assert from "node:assert/strict"
import { test } from "node:test"
import { createContextCommands } from "../../../../../src/contexts/project-knowledge/infrastructure/opencode/context-commands.ts"

test("context commands map to explicit Cartographer operations", () => {
  const commands = createContextCommands()
  assert.match(commands["context-init"].template, /mode=initialize/)
  assert.match(commands["context-update"].template, /mode=update/)
  assert.match(commands["context-review"].template, /mode=review/)
  assert.match(commands["context-review"].template, /do not claim/)
})
