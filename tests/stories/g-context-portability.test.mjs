// Epic G — Context and cost (portable map maintenance).
//
//   US-56  a silent, instruction-driven cartographer for agents without subagents
//
// The feature under test is the per-target map-maintenance section composed by the
// portable render system. OpenCode keeps its hook-driven auto cartographer; other
// targets either delegate (Claude Code, which has subagents but no hook) or carry an
// inline first-person procedure (targets with no subagents). The rendered `context`
// role remains the single source of the cartographer procedures.

import { test } from "node:test"
import assert from "node:assert/strict"
import { AGENTS } from "../../src/agents.ts"
import { buildInstructionModel, extractSection } from "../../src/lib/render/model.ts"
import { TARGETS } from "../../src/lib/render/targets/index.ts"
import { CONTEXT_DIR, LEGACY_CONTEXT_DIR } from "../../src/lib/context-dir.ts"

const model = buildInstructionModel()

/** Extract a top-level `## ...` section's body (up to the next `## ` heading). */
const sectionBody = (doc, heading) => {
  const marker = `## ${heading}`
  const start = doc.indexOf(marker)
  assert.notEqual(start, -1, `missing section: ${heading}`)
  const after = doc.slice(start + marker.length)
  const next = after.search(/\n## /)
  return next === -1 ? after : after.slice(0, next)
}

/** The composed instructions document(s) for a target. */
const instructionDocs = (targetId) => {
  const files = TARGETS[targetId].compose(model)
  // instruction-bearing docs only (not role/command stubs). The instructions doc
  // carries the "## Map maintenance" section; role/command files do not.
  const picked = files.filter((f) => f.content.includes("## Map maintenance"))
  assert.ok(picked.length > 0, `${targetId} must emit an instructions document`)
  return picked.map((f) => f.content)
}

const INLINE_TARGETS = ["codex", "copilot", "generic", "antigravity"]

test("[US-56] subagents:false targets compose an inline, first-person Map maintenance section", () => {
  for (const id of INLINE_TARGETS) {
    for (const doc of instructionDocs(id)) {
      const body = sectionBody(doc, "Map maintenance")
      assert.match(body, /You are the cartographer here/, `${id}: inline body must be first-person`)
      assert.match(body, /silently/i, `${id}: inline body must say silent`)
      assert.match(body, /### Role: context/, `${id}: inline body must point to the context role`)
      assert.doesNotMatch(body, /cartographer updates the map automatically/, `${id}: must not claim auto cartographer in top-level section`)
      assert.doesNotMatch(body, /Never edit/, `${id}: must not forbid editing in top-level section`)
    }
  }
})

test("[US-56] claude-code delegates map maintenance to the lacode-context subagent", () => {
  for (const doc of instructionDocs("claude-code")) {
    const body = sectionBody(doc, "Map maintenance")
    assert.match(body, /lacode-context/, "claude-code must name the lacode-context subagent")
    assert.match(body, /subagent/i, "claude-code must mention delegation to a subagent")
    assert.doesNotMatch(body, /You are the cartographer here/, "claude-code must not inline the cartographer body")
  }
})

test("[US-56] opencode keeps auto map maintenance and the auto body comes from the explore prompt", () => {
  assert.equal(TARGETS.opencode.mapMaintenance, "auto")
  assert.equal(model.mapMaintenanceAuto, extractSection(AGENTS.explore.prompt, "# Map maintenance"))
  assert.match(model.mapMaintenanceAuto, /cartographer updates the map\s+automatically/)
  // The rendered/injected model retains auto (no behavioral change) and carries the auto body.
  const exported = TARGETS.opencode.compose(model)[0].content
  const payload = JSON.parse(exported)
  assert.equal(payload._lacodeRender, "<!-- lacode:render target=opencode schema=v1 -->")
  // the injected agent prompts retain the auto wording (real newline in the prompt string)
  const explorePrompt = payload.agent.explore?.prompt ?? ""
  assert.match(explorePrompt, /cartographer updates the map\s+automatically/)
})

test("[US-56] the inline block is a pointer to the context role and does not restate budgets", () => {
  const inline = model.mapMaintenanceInline
  assert.match(inline, /### Role: context/, "inline block must point to the context role")
  // Budget numbers belong to the single cartographer procedure (the context role), not the inline pointer.
  const roleContext = model.roles.find((r) => r.id === "context")
  assert.ok(roleContext, "context role must exist in the model")
  const roleText = roleContext.prompt
  for (const budget of ["150", "200", "120"]) {
    assert.match(roleText, new RegExp(`\\b${budget}\\b`), `budget ${budget} must live in the context role procedure`)
    assert.doesNotMatch(inline, new RegExp(`\\b${budget}\\b`), `budget ${budget} must not be restated in the inline block`)
  }
})

test("[US-56] the inline block includes the legacy migration instruction for both dir constants", () => {
  assert.match(model.mapMaintenanceInline, new RegExp(CONTEXT_DIR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
  assert.match(model.mapMaintenanceInline, new RegExp(LEGACY_CONTEXT_DIR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
  assert.match(model.mapMaintenanceInline, /pre-rename home/)
  assert.match(model.mapMaintenanceInline, /Move its files/)
})

test("[US-56] every target declares the specified mapMaintenance mode", () => {
  const expected = {
    opencode: "auto",
    "claude-code": "delegate",
    codex: "inline",
    copilot: "inline",
    generic: "inline",
    antigravity: "inline",
  }
  const ids = Object.keys(TARGETS).sort()
  assert.deepEqual(ids, Object.keys(expected).sort(), "target set must match exactly")
  for (const [id, mode] of Object.entries(expected)) {
    assert.equal(TARGETS[id].mapMaintenance, mode, `${id} mapMaintenance`)
    assert.ok(["auto", "delegate", "inline"].includes(TARGETS[id].mapMaintenance), `${id} must declare a mapMaintenance value`)
  }
})
