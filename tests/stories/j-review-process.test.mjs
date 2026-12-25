import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import { AGENTS, buildAgentSet } from "../../src/agents.ts"
import { verifyWriterRule } from "../../src/lib/writer-rule.ts"
import { bootLaCode, stubInput } from "./_harness.mjs"

const ROOT = "/srv/work/app"

const patternMatches = (pattern, file) => {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  return new RegExp(`^${escaped}$`, "s").test(file)
}

const verdict = (rule, file) => {
  if (rule === undefined) return "allow"
  if (typeof rule === "string") return rule
  let winner = rule["*"] ?? "allow"
  for (const [pattern, value] of Object.entries(rule)) {
    if (patternMatches(pattern, file)) winner = value
  }
  return winner
}

const bashPatternMatches = (pattern, command) => {
  const normalized = pattern.replace(/\\/g, "/")
  let escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  escaped = escaped.replace(/ \.\*$/, "( .*)?")
  return new RegExp(`^${escaped}$`, "s").test(command.replace(/\\/g, "/"))
}

const winningBash = (command) => {
  const rule = buildAgentSet().review.permission.bash
  const match = Object.entries(rule).findLast(([pattern]) => bashPatternMatches(pattern, command))
  return match ? match[1] : "ask"
}

test("[US-49] the review agent is a visible non-pooled primary with no model or tools", () => {
  const set = buildAgentSet()
  const names = Object.keys(set).filter((name) => name === "review" || name.startsWith("review-"))
  assert.deepEqual(names, ["review"])

  const def = set.review
  assert.equal(def.mode, "primary")
  assert.equal(def.hidden, undefined)
  assert.equal(def.temperature, 0.1)
  assert.equal(Object.prototype.hasOwnProperty.call(def, "model"), false)
  assert.equal(Object.prototype.hasOwnProperty.call(def, "tools"), false)

  const perm = def.permission
  assert.equal(Object.prototype.hasOwnProperty.call(perm ?? {}, "write"), false)
  assert.equal(perm.read, "allow")
  assert.equal(perm.glob, "allow")
  assert.equal(perm.grep, "allow")
  assert.equal(perm.list, "allow")
  assert.equal(perm.webfetch, "ask")
  assert.equal(perm.websearch, "ask")
  assert.equal(perm.question, "allow")
  assert.equal(perm.external_directory, "ask")
  assert.equal(Object.prototype.hasOwnProperty.call(perm.bash, "*<*"), false)
  assert.ok(Object.keys(AGENTS).indexOf("review") > Object.keys(AGENTS).indexOf("plan"))
  assert.ok(Object.keys(AGENTS).indexOf("review") < Object.keys(AGENTS).indexOf("explore"))
})

test("[US-49] edit is allowed for ordinary files but denied for the map and AGENTS.md", () => {
  const edit = buildAgentSet().review.permission.edit
  assert.equal(edit["*"], "allow")

  const narrow = [
    ".lacode/context/**",
    "*/.lacode/context/**",
    "AGENTS.md",
    "*/AGENTS.md",
  ]
  for (const key of narrow) {
    assert.equal(edit[key], "deny", `${key} must be denied`)
  }

  // LAST match wins: every narrow deny must be declared after the broad allow,
  // or the broad allow would override it and reopen the map/AGENTS.md.
  const keys = Object.keys(edit)
  const broad = keys.indexOf("*")
  for (const key of narrow) {
    assert.ok(keys.indexOf(key) > broad, `"${key}" must come AFTER "*"; order decides the winner`)
  }

  for (const file of ["src/agents.ts", "docs/REVIEW.md", "tests/stories/x.test.mjs"]) {
    assert.equal(verdict(edit, file), "allow", `${file} must be allowed`)
  }
  for (const file of [
    ".lacode/context/architecture.md",
    "repo/.lacode/context/architecture.md",
    "AGENTS.md",
  ]) {
    assert.equal(verdict(edit, file), "deny", `${file} must be denied`)
  }
})

test("[US-49] review may spawn only the bare pooled bases, never arbitrary agents", () => {
  const perm = buildAgentSet().review.permission
  assert.deepEqual(perm.task, { "*": "deny", "explore*": "allow", "implement*": "allow" })

  for (const name of ["explore", "implement"]) {
    assert.equal(verdict(perm.task, name), "allow", `${name} must be allowed`)
  }
  for (const name of ["context", "instructions", "expert", "basic"]) {
    assert.notEqual(verdict(perm.task, name), "allow", `${name} must not be allowed`)
  }
  // The wildcard patterns also let the plugin's own internal slot rewrite pass
  // the later permission check; direct variant names are rejected by the task
  // hook and are hidden from the agent list by mode:primary.
  assert.equal(verdict(perm.task, "explore-4"), "allow")
})

test("[US-49] the shipped agent set with the review agent still has no second writer", () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-review-us49-"))
  try {
    const live = join(dir, "shipped-agents.jsonc")
    writeFileSync(
      live,
      JSON.stringify({
        agent: Object.fromEntries(
          Object.entries(buildAgentSet()).map(([name, def]) => [name, { permission: def.permission }]),
        ),
      }),
    )

    for (const [root, map] of [
      [ROOT, join(ROOT, ".lacode", "context")],
      ["/", join(homedir(), ".lacode", "context")],
      ["/srv/work/app", "/srv/work/app/.lacode/context"],
    ]) {
      assert.equal(
        verifyWriterRule(live, map, root),
        undefined,
        `shipped config must have no second writer for root ${root}`,
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("[US-49] the review prompt carries the map and subagent-report rules", () => {
  const prompt = buildAgentSet().review.prompt
  assert.match(prompt, /Never edit `\.lacode\/context\/` or `\.opencode\/context\/`; the cartographer updates it automatically, so do not report map findings to the user\./)
  assert.match(prompt, /Subagent reports are claims too\. Verify anything that matters with git before relying on it\./)
})

test("[US-49] the prompt permits fixes only on request and leaves them unstaged", () => {
  const prompt = buildAgentSet().review.prompt
  assert.match(prompt, /When I ask you to fix a finding/)
  assert.match(prompt, /The fix stays unstaged and unapproved until I stage it\./)
  assert.match(prompt, /never make a change I did not ask for/i)
  assert.match(prompt, /Never edit `\.lacode\/context\/` or `\.opencode\/context\/`; the cartographer updates it automatically, so do not report map findings to the user\./)
})

test("[US-49] the prompt makes staging the approval signal and soft-prohibits git add", () => {
  const prompt = buildAgentSet().review.prompt
  assert.match(prompt, /a file is approved exactly when it is staged/i)
  assert.match(prompt, /Staging is soft-prohibited: do not run `git add` unless I explicitly ask for or approve staging\./)
  assert.match(prompt, /Do not run `git add` unless I explicitly ask for or approve staging; reading the index/)
  assert.match(prompt, /Do not run `git add` unless I explicitly ask for or approve staging: approving is my act of staging, not yours\./)
  assert.match(prompt, /I approve by staging, never you/)
  assert.doesNotMatch(prompt, /ask whether they count as already approved/)
  assert.doesNotMatch(prompt, /You never stage and never run `git add`/)
  assert.doesNotMatch(prompt, /Never run `git add` or otherwise modify the git index/)
})

test("[US-49] the prompt stages one feature at a time and then dequeues the next feature", () => {
  const prompt = buildAgentSet().review.prompt
  // Never stage more than one feature at once; stage only the current open feature.
  assert.match(prompt, /Stage only the current open feature, one feature at a time: never stage several features at once, and never stage ahead\./)
  assert.match(prompt, /stage only the current open feature's files — never more than one feature at once, and never a feature ahead\./)
  assert.match(prompt, /When I tell you to stage, run `git add` on the current open feature's files only — never more than one feature at once, never another feature's files, and never stage ahead\./)
  // After staging, dequeue (pop) the next feature from the remaining features for review.
  assert.match(prompt, /dequeue \(pop\) the next feature from the remaining features and make it the current feature under review/)
  assert.match(prompt, /Never stage multiple features at once: when I tell you to stage, run `git add` only on the current open feature's files, then dequeue \(pop\) the next feature from the remaining features for review/)
  assert.doesNotMatch(prompt, /enqueue/i)
})

test("[US-49] the prompt auto-lists only unstaged/untracked files when advancing to the next feature", () => {
  const prompt = buildAgentSet().review.prompt
  // Automatic listing on advancing to the next section/feature, scoped to that feature's paths.
  assert.match(prompt, /advance to the next section\/feature/)
  assert.match(prompt, /automatically list that feature's unstaged and untracked files/)
  assert.match(prompt, /git diff --name-only -- <paths>/)
  assert.match(prompt, /git ls-files -o --exclude-standard -- <paths>/)
  assert.match(prompt, /without being asked/)
  // Staged files are never listed; staging is the user's approval signal.
  assert.match(prompt, /Staged files are never listed/)
  assert.match(prompt, /staging is the user's approval signal/)
  assert.match(prompt, /only the user stages/)
  assert.match(prompt, /Treat staged files as approved without listing them/)
  // No listing of already-staged files as approved.
  assert.doesNotMatch(prompt, /list already-staged files separately as approved/)
  assert.doesNotMatch(prompt, /files approved \(staged\)/)
  // No unfiltered `git status --porcelain` used for listing/inventory anywhere in the prompt.
  assert.doesNotMatch(prompt, /git status --porcelain/)
})

test("[US-49] the prompt requires an auto-updated todo list and a Next step line", () => {
  const prompt = buildAgentSet().review.prompt
  assert.match(prompt, /Todo list and next step \(always\)/)
  assert.match(prompt, /Maintain the session todo list with the todo tool \(`todowrite`\) automatically/)
  assert.match(prompt, /End every response with exactly one line `Next step: <the single action I should take next>`/)
  assert.match(prompt, /Keep the session todo list current automatically and end every response with a `Next step:` line/)
})

test("[US-49] a user-defined review agent is kept byte-identical while the rest are injected", async () => {
  const mine = {
    description: "MY reviewer",
    mode: "primary",
    prompt: "MY REVIEW PROMPT",
    permission: { edit: "deny" },
    temperature: 0.7,
  }
  const stub = stubInput()
  const hooks = await bootLaCode(stub)
  const cfg = { agent: { review: { ...mine } } }
  await hooks.config(cfg)

  assert.deepEqual(cfg.agent.review, mine, "a user's review agent must survive injection untouched")
  assert.ok(cfg.agent.explore, "the rest of the set must still be injected")
  await hooks.dispose()
})

test("[US-49] with enabled:false no review agent is injected", async () => {
  const stub = stubInput()
  const hooks = await bootLaCode(stub, { enabled: false })
  const cfg = {}
  await hooks.config(cfg)

  assert.equal(cfg.agent?.review, undefined, "the off switch must not inject the review agent")
  await hooks.dispose()
})

test("[US-49] bash allows the listed read-only commands and asks for staging", () => {
  const allowed = [
    "git status --porcelain",
    "git diff --name-status -M",
    "git diff --numstat",
    "git log --oneline",
    "git show HEAD",
    "git ls-files -o --exclude-standard",
    "sort",
    "sort -u",
    "uniq",
    "uniq -c",
    "uniq -d",
    "comm -3 a b",
    "wc -l",
    "printf '%s\\n' a b",
  ]
  for (const cmd of allowed) {
    assert.equal(winningBash(cmd), "allow", `${cmd} must be allowed`)
  }
  assert.equal(winningBash("git add -- src/a.ts"), "ask")
})

test("[US-49] bash asks for unlisted commands and every write path", () => {
  const denied = [
    "git commit -m x",
    "git push",
    "git reset --hard",
    "git checkout -- .",
    "git stash",
    "git clean -fd",
    "rm -rf x",
    "echo x > f",
    "git diff > f",
    "git diff --output=f",
    "git diff --ext-diff",
    "git difftool",
    "sort -o f",
    "uniq a b",
  ]
  for (const cmd of denied) {
    const action = winningBash(cmd)
    assert.notEqual(action, "allow", `${cmd} must not be allowed`)
    assert.equal(action, "ask", `${cmd} must ask by the bash table`)
  }

  const compound = "git status && git push"
  const parts = compound.split(/\s*&&\s*/)
  assert.deepEqual(parts, ["git status", "git push"])
  assert.equal(winningBash("git status"), "allow")
  assert.equal(winningBash("git push"), "ask")
  assert.ok(parts.some((part) => winningBash(part) !== "allow"), "compound command must not be fully allowed")
})

test("[US-49] bash asks for staging so approval stays the user's explicit act", () => {
  for (const cmd of [
    "git add",
    "git add -- src/a.ts",
    "git add -- .",
    "git add -- -A",
    "git add -- -u",
  ]) {
    assert.equal(winningBash(cmd), "ask", `${cmd} must ask (soft-prohibited)`)
  }
})

test("[US-49] the prompt's coverage check is neither denied nor asked", () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-review-us49-cov-"))
  try {
    const run = (args) => {
      const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" })
      assert.equal(res.status, 0, res.stderr || res.stdout)
      return res.stdout
    }
    run(["init"])
    run(["config", "user.email", "test@example.com"])
    run(["config", "user.name", "Test"])
    writeFileSync(join(dir, "a.txt"), "a\n")
    writeFileSync(join(dir, "b.txt"), "b\n")
    run(["add", "a.txt", "b.txt"])
    run(["commit", "-m", "init"])
    writeFileSync(join(dir, "a.txt"), "a2\n")
    writeFileSync(join(dir, "b.txt"), "b2\n")

    const script = "comm -3 <(git diff --name-only | sort) <(printf '%s\\n' a.txt b.txt | sort)"
    const res = spawnSync("bash", ["-c", script], { cwd: dir, encoding: "utf8" })
    assert.equal(res.status, 0, res.stderr || res.stdout)

    const commands = [
      script,
      "git diff --name-only",
      "sort",
      "printf '%s\\n' a.txt b.txt",
    ]
    for (const cmd of commands) {
      const action = winningBash(cmd)
      assert.equal(action, "allow", `${cmd} must be allow, got ${action}`)
      assert.notEqual(action, "deny", `${cmd} must not be denied`)
      assert.notEqual(action, "ask", `${cmd} must not be asked`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
