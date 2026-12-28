import test from "node:test"
import assert from "node:assert/strict"
import { deriveSubagentSessionPermission, isSubagentDepthAllowed } from "../../../../src/contexts/dispatch/infrastructure/opencode/subagent-permissions.ts"

test("inherits parent denies and external-directory restrictions", () => {
  const result = deriveSubagentSessionPermission({
    parentSessionPermission: [
      { permission: "read", pattern: "*", action: "allow" },
      { permission: "bash", pattern: "*", action: "deny" },
      { permission: "external_directory", pattern: "/private/**", action: "ask" },
    ],
    subagentPermission: [],
  })
  assert.deepEqual(result, [
    { permission: "bash", pattern: "*", action: "deny" },
    { permission: "external_directory", pattern: "/private/**", action: "ask" },
    { permission: "todowrite", pattern: "*", action: "deny" },
    { permission: "task", pattern: "*", action: "deny" },
  ])
})

test("does not deny tools explicitly present in the subagent permission rules", () => {
  const result = deriveSubagentSessionPermission({
    parentSessionPermission: [],
    subagentPermission: [
      { permission: "task", pattern: "*", action: "allow" },
      { permission: "todowrite", pattern: "*", action: "ask" },
    ],
    primaryTools: ["read", "bash"],
  })
  assert.deepEqual(result, [
    { permission: "read", pattern: "*", action: "deny" },
    { permission: "bash", pattern: "*", action: "deny" },
  ])
})

test("subagent nesting follows OpenCode depth semantics", () => {
  assert.equal(isSubagentDepthAllowed(0), true)
  assert.equal(isSubagentDepthAllowed(1), false)
  assert.equal(isSubagentDepthAllowed(1, 2), true)
  assert.equal(isSubagentDepthAllowed(2, 2), false)
})
