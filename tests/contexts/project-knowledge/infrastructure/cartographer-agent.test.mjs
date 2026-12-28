import test from "node:test"
import assert from "node:assert/strict"
import { CARTOGRAPHER_AGENT_NAME, createCartographerAgentDefinition } from "../../../../src/contexts/project-knowledge/infrastructure/opencode/cartographer-agent.ts"

test("Cartographer is a restricted single-writer subagent", () => {
  const agent = createCartographerAgentDefinition()
  assert.equal(CARTOGRAPHER_AGENT_NAME, "lacode-context")
  assert.equal(agent.mode, "subagent")
  assert.equal(agent.permission.edit["*"], "deny")
  assert.equal(agent.permission.edit[".lacode/context/architecture.md"], "allow")
  assert.equal(agent.permission.edit[".lacode/context/unowned.md"], undefined)
  assert.equal(agent.permission.write["*"], "deny")
  assert.equal(agent.permission.write[".lacode/context/vocab.md"], "allow")
  assert.equal(agent.permission.write[".lacode/context/unowned.md"], undefined)
  assert.equal(agent.permission.patch, "deny")
  assert.equal(agent.permission.apply_patch, "deny")
  assert.equal(agent.permission.bash["find *"], undefined)
  assert.equal(agent.permission.bash["git log*"], undefined)
  assert.equal(agent.permission.task["*"], "deny")
  assert.equal(agent.permission.external_directory["*"], "deny")
  assert.equal(agent.permission.read["**/.env*"], "deny")
  assert.equal(agent.permission.read["**/*.p12"], "deny")
  assert.equal(agent.permission.read["**/id_ed25519*"], "deny")
  assert.equal(agent.permission.read["**/.aws/**"], "deny")
  assert.equal(agent.permission.read["**/.opencode/**"], "deny")
  assert.equal(agent.permission.grep["**/credentials.*"], "deny")
})
