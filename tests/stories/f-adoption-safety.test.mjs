// Epic F -- Adoption and safety.
//
//   US-15  one-line install with sane defaults
//   US-16  merges, never clobbers
//   US-17  a single off switch
//   US-24  tool grants are documented, not injected
//
// US-15 and US-17 are tested against an "installed package" fixture: the exact
// file set `package.json.files` publishes (dist/, presets/, package.json), in a
// temp directory with a temp HOME. That is the only honest way to test "a fresh
// machine with no LaCode config" -- running from the working tree would find
// this repo's own opencode.jsonc and its own ~/.config/lacode, and quietly pass
// for the wrong reason. The fixture builds dist/ through the same
// `scripts/build.mjs` that `prepack` runs, so the tests and the tarball cannot
// disagree about what ships.

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { build } from "../../scripts/build.mjs"
import { ROOT, bootLaCode, cleanupAll, scratch, spawn, stubInput } from "./_harness.mjs"

test.after(cleanupAll)

const manifest = () => JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))

let built = false
/** Compile dist/ once per test process — the fixture ships whatever files ships. */
const ensureBuilt = async () => {
  if (built) return
  await build()
  built = true
}

/** A recursive listing, used to prove a directory was left completely untouched. */
const existing = (dir, prefix = "") => {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const name = `${prefix}${entry.name}`
    return entry.isDirectory() ? existing(join(dir, entry.name), `${name}/`) : [name]
  })
}

/** Copy the file set the published package ships into `pkgDir`. */
const copyPublishedFiles = (pkgDir) => {
  for (const entry of manifest().files) {
    if (entry.endsWith(".md")) {
      // Document entries are optional for behaviour; skip so the fixture does
      // not need a LICENSE file that may not exist in a fresh checkout.
      continue
    }
    const from = join(ROOT, entry)
    if (!existsSync(from)) continue
    cpSync(from, join(pkgDir, entry), { recursive: true })
  }
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify(manifest(), null, 2))
}

/** A temp directory holding exactly the files the published package ships. */
const installedPackage = async () => {
  await ensureBuilt()
  const dir = scratch("installed-")
  copyPublishedFiles(dir)
  // Runtime deps and peers are supplied by the host install, never shipped:
  // linking the repo's copies into node_modules mirrors what an install
  // produces and proves the package resolves without vendoring.
  mkdirSync(join(dir, "node_modules"), { recursive: true })
  symlinkSync(join(ROOT, "node_modules", "@opencode-ai"), join(dir, "node_modules", "@opencode-ai"), "dir")
  symlinkSync(join(ROOT, "node_modules", "jsonc-parser"), join(dir, "node_modules", "jsonc-parser"), "dir")
  return dir
}

/** Run with a temp HOME so nothing can be read from or written to the real one. */
const withHome = async (home, fn) => {
  const previous = { HOME: process.env.HOME, XDG: process.env.XDG_DATA_HOME }
  process.env.HOME = home
  process.env.XDG_DATA_HOME = join(home, ".local", "share")
  try {
    return await fn()
  } finally {
    if (previous.HOME === undefined) delete process.env.HOME
    else process.env.HOME = previous.HOME
    if (previous.XDG === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous.XDG
  }
}

/** Boot the plugin the way a consumer does: through the `.` the manifest declares. */
const bootFrom = async (dir, options) => {
  const { default: LaCode } = await import(pathToFileURL(join(dir, manifest().exports["."])).href)
  const stub = stubInput()
  const hooks = await LaCode(stub.input, options)
  return { stub, hooks }
}

// ---------------------------------------------------------------------------
// US-15 -- one-line install
// ---------------------------------------------------------------------------

test("[US-15] one config line is enough: a bare config boots and delivers the whole agent set", async () => {
  // What a new user writes is `{"plugin": ["@lawaty/lacode"]}` plus whatever
  // opencode hands the config hook. Nothing else is required, so this asserts
  // the value is delivered from an otherwise-empty config -- no hand-written
  // agents, no hand-written commands, no manual preset.
  const stub = stubInput()
  const { default: LaCode } = await import(join(ROOT, "src", "index.ts"))
  // The pool's STATE directory is isolated (not its config): a developer's live
  // cooldowns must not decide whether a bare config can route. Preflight is off
  // so the session recorder sees only the spawn this test is about.
  const hooks = await LaCode(stub.input, { dir: scratch("pool-state-"), preflightMs: 0 })
  const cfg = { plugin: ["@lawaty/lacode"] }
  await hooks.config(cfg)

  for (const agent of ["build", "plan", "explore", "implement", "context"]) {
    assert.ok(cfg.agent[agent], `${agent} must be injected by the single config line`)
  }
  for (const command of ["context-init", "context-update", "context-review"]) {
    assert.ok(cfg.command[command], `/${command} must be injected by the single config line`)
  }
  // The plugin injects NO standing instruction — the map protocol lives in the
  // cartographer's own prompt, not in a config-level rule.
  assert.equal(cfg.instructions, undefined, "the plugin must not inject any standing instruction")

  // And the injected set actually routes work, so this is value, not decoration.
  const { routed } = await spawn(hooks, cfg, {})
  assert.match(routed, /^explore-[1-9]$/, `delegated work must route to a pool slot, got ${routed}`)
  await hooks.dispose()
})

test("[US-15] with no configuration at all, the installed package falls back to shipped defaults and works", async () => {
  const dir = await installedPackage()
  const home = scratch("fresh-home-")
  // Control: the fixture really is the published shape, and really has no
  // user config for the pool to read.
  assert.ok(existsSync(join(dir, manifest().exports["."])), "the entry point the manifest declares must be present")
  assert.ok(existsSync(join(dir, "presets", "free-tier.json")))
  assert.ok(!existsSync(join(dir, "src")), "the tarball carries the built package, not the TypeScript sources")
  assert.ok(!existsSync(join(dir, "opencode.jsonc")), "an installed package has no opencode.jsonc")

  const { hooks, stub } = await withHome(home, async () => {
    const booted = await bootFrom(dir, { id: "us15-fresh", dir: scratch() })
    const cfg = {}
    await booted.hooks.config(cfg)
    assert.ok(cfg.agent["explore"], "shipped defaults must supply the agents with no user config")
    const { routed, model } = await spawn(booted.hooks, cfg, {})
    assert.match(routed, /^explore-[1-9]$/, "routing must work out of the box")
    await booted.hooks.dispose()
    return booted
  })

  // The bundled preset was the source, and it was reported as such.
  const bound = stub.text().find((line) => line.includes("bound"))
  assert.ok(bound, `the pool must report what it bound:\n${stub.text().join("\n")}`)
  assert.match(bound, /presets\/free-tier\.json/, `with no user config the bundled preset must be used: ${bound}`)
  void hooks
})

test("[US-15] the peer dependency is declared, not duplicated inside the package", async () => {
  const pkg = manifest()
  assert.equal(pkg.peerDependencies?.["@opencode-ai/plugin"], "1.18.34", "the SDK must be declared as a peer")
  assert.ok(
    !Object.keys(pkg.dependencies ?? {}).includes("@opencode-ai/plugin"),
    "the peer must not also be a hard dependency: that is duplication",
  )
  assert.ok(!pkg.files.includes("node_modules"), "node_modules must not be published")

  // And the source imports it as a peer, never vendored: there is exactly one
  // module importing it, and no local copy of it in the tree.
  for (const file of ["src/index.ts", "src/plugins/agent-pool.ts", "src/plugins/notify.ts", "src/plugins/context-autoupdate.ts"]) {
    const source = readFileSync(join(ROOT, file), "utf8")
    assert.match(source, /from "@opencode-ai\/plugin"/, `${file} must import the declared peer`)
  }
  assert.ok(!existsSync(join(ROOT, "src", "node_modules")), "the SDK must never be vendored into the package")
})

test("[US-15] every entry point the manifest publishes is built JavaScript, not a TypeScript source", async () => {
  await ensureBuilt()
  const pkg = manifest()

  // The manifest is the contract, so read it rather than a copy of it: a new
  // subpath added without a build is the exact defect this asserts against.
  const entryPoints = [
    ...Object.entries(pkg.exports).map(([subpath, target]) => ({ subpath, target })),
    ...Object.entries(pkg.bin).map(([subpath, target]) => ({ subpath: `bin ${subpath}`, target })),
  ].filter(({ subpath }) => subpath !== "./package.json")

  assert.ok(entryPoints.length >= 6, "the plugin, four subpaths and the CLI are all published")

  for (const { subpath, target } of entryPoints) {
    assert.equal(typeof target, "string", `${subpath} must be a single path`)
    assert.ok(!target.endsWith(".ts"), `${subpath} must not publish TypeScript: node refuses to strip types under node_modules (${target})`)
    assert.ok(!target.includes("node_modules"), `${subpath} must not point into node_modules (${target})`)
    assert.ok(!target.startsWith("./src/"), `${subpath} must point at the build, not the sources (${target})`)
    // npm normalizes a leading "./" away on publish (bin becomes
    // "dist/lacode.js"); both forms point into the built tree, so accept both
    // rather than forcing the manifest back into a form npm rewrites.
    assert.ok(target.startsWith("./dist/") || target.startsWith("dist/"), `${subpath} must point into dist/ (${target})`)
    assert.ok(pkg.files.includes(target.replace(/^(?:\.\/)?([^/]+)\/.*$/, "$1")), `files must ship ${target}, or the tarball has a dangling entry point`)

    const file = join(ROOT, target)
    assert.ok(existsSync(file), `${subpath} -> ${target} does not exist; run \`npm run build\``)

    // `node --check` parses as JavaScript and REJECTS type syntax, so this is a
    // real proof of "plain JS" rather than a regex that a comment could fake.
    const checked = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" })
    assert.equal(checked.status, 0, `${target} is not plain JavaScript:\n${checked.stderr}`)
  }

  // The CLI is spawned, not imported: it has to arrive executable.
  const cli = join(ROOT, pkg.bin.lacode)
  assert.ok(readFileSync(cli, "utf8").startsWith("#!/usr/bin/env node"), "the built CLI must keep its shebang so npm can link it")
  assert.ok(statSync(cli).mode & 0o111, "the built CLI must ship with the executable bit set")
})

test("[US-15] the published package loads and runs from inside node_modules, where node refuses to strip types", async () => {
  await ensureBuilt()
  // Laid out the way npm lays it out, because the location IS the bug: node
  // strips types natively from 22.18 and refuses to under node_modules, which
  // is why `lacode --help` died with ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING
  // on a global install while opencode (a Bun binary) kept working perfectly.
  const dir = scratch("installed-nm-")
  const pkgDir = join(dir, "node_modules", "@lawaty", "lacode")
  mkdirSync(pkgDir, { recursive: true })
  copyPublishedFiles(pkgDir)
  mkdirSync(join(dir, "node_modules", "@opencode-ai"), { recursive: true })
  // Runtime deps the package declares (and the host install provides) must be
  // resolvable from the installed location, the same way a real npm install
  // would lay them out. The SDK is a declared dependency (externalized by the
  // build), so the consumer resolves it from node_modules at runtime.
  symlinkSync(join(ROOT, "node_modules", "@opencode-ai", "plugin"), join(dir, "node_modules", "@opencode-ai", "plugin"), "dir")
  symlinkSync(join(ROOT, "node_modules", "@opencode-ai", "sdk"), join(dir, "node_modules", "@opencode-ai", "sdk"), "dir")
  symlinkSync(join(ROOT, "node_modules", "jsonc-parser"), join(dir, "node_modules", "jsonc-parser"), "dir")

  // A consumer importing the package BY NAME, the way a plugin host does.
  const consumer = join(dir, "consumer.mjs")
  writeFileSync(
    consumer,
    [
      'import plugin from "@lawaty/lacode"',
      'import { encodePayload } from "@lawaty/lacode/tunnel"',
      'import { splitModel } from "@lawaty/lacode/pool"',
      'console.log(JSON.stringify({ plugin: typeof plugin, payload: encodePayload({ title: "t" }), model: splitModel("openrouter/nvidia/x:free") }))',
    ].join("\n"),
  )
  const imported = spawnSync(process.execPath, [consumer], { cwd: dir, encoding: "utf8" })
  assert.equal(imported.status, 0, `a plain node consumer must be able to import the installed package:\n${imported.stderr}`)
  const seen = JSON.parse(imported.stdout.trim())
  assert.equal(seen.plugin, "function", "the default export must be the plugin factory")
  assert.match(seen.payload, /^t\n/, `the tunnel subpath must resolve to real code: ${seen.payload}`)
  assert.deepEqual(seen.model, { provider: "openrouter", id: "nvidia/x:free" }, "the pool subpath must resolve to real code")

  // And the CLI, run exactly as npm's bin link would run it.
  const help = spawnSync(process.execPath, [join(pkgDir, manifest().bin.lacode), "--help"], { encoding: "utf8" })
  assert.equal(help.status, 0, `\`lacode --help\` must exit 0 on an install:\n${help.stderr}`)
  assert.match(help.stdout, /lacode notify TITLE/, `the CLI must print its usage:\n${help.stdout}`)
})

// ---------------------------------------------------------------------------
// US-15 -- the manifest the loader resolves, and the loader that does not
//
// opencode 1.18.35 installs an npm plugin correctly and then resolves its entry
// point through a path that only honours `exports["./server"]` or a top-level
// `main`. LaCode publishes `exports["."]`, so the bare specifier installs the
// package and then drops it: zero agents injected, no error, no log line. A
// `file://<installed>/dist/index.js` entry loads the full agent set.
//
// So `main` and `exports["./server"]` are published as well. They are the shapes
// a resolver following the documented convention consults, and on versions that
// honour them they may make the bare specifier work -- which is worth having for
// a package whose whole pitch is a one-line install. They are NOT a fix for
// 1.18.35: adding either of them to the INSTALLED cache copy was tested there and
// the bare specifier still loaded nothing.
//
// No other version has been tested in either direction, so the README's version
// table records 1.18.35 as verified and every other version as unknown, and the
// install guidance is written as a procedure (add, verify, fall back to a
// `file://` entry) rather than as instructions for one version. These tests pin
// the manifest fields, pin the README's honesty about what they do and do not
// buy, and pin that no version is claimed without evidence.
// ---------------------------------------------------------------------------

test("[US-15] the manifest publishes every entry-point shape a plugin loader may resolve", async () => {
  await ensureBuilt()
  const pkg = manifest()

  // The two shapes the loader is known to consult, both pointing at the built
  // plugin rather than at a source file or a bare directory.
  assert.equal(pkg.main, "./dist/index.js", "a resolver that reads only `main` must still find the plugin")
  assert.equal(pkg.exports["./server"], "./dist/index.js", "a resolver that reads only `exports[\"./server\"]` must still find the plugin")

  // Forward-compatibility additions only: the subpath this package has always
  // published is still the plugin, and every pre-existing subpath still points
  // exactly where it did.
  assert.equal(pkg.exports["."], "./dist/index.js", "`exports[\".\"]` must survive the forward-compat additions")
  assert.equal(pkg.exports["./pool"], "./dist/pool.js")
  assert.equal(pkg.exports["./agents"], "./dist/agents.js")
  assert.equal(pkg.exports["./commands"], "./dist/commands.js")
  assert.equal(pkg.exports["./tunnel"], "./dist/tunnel.js")
  assert.equal(pkg.exports["./package.json"], "./package.json")

  // A declared entry point that does not exist is a dangling specifier, which is
  // exactly the silent no-op the reader is being sent here to avoid.
  for (const target of [pkg.main, pkg.exports["./server"], pkg.exports["."]]) {
    assert.ok(existsSync(join(ROOT, target)), `${target} must exist, or the loader resolves to nothing; run \`npm run build\``)
  }
})

/**
 * The `## Getting started` chapter, as text.
 *
 * Deliberately NOT anchored to a `###` heading. Pinning the exact string
 * "### If the plugin does not load on opencode 1.18.35" and its GitHub anchor
 * would make rewording a heading — which is exactly what a restructure does —
 * fail a test that has nothing to say about wording. These assertions are about
 * the substance a reader needs, so they locate the chapter by its stable
 * top-level heading and then require the concepts to be present.
 *
 * The chapter is still a meaningful scope: nothing outside `## Getting started`
 * discusses the cache, the `file://` fallback or which versions are verified, so
 * a claim satisfied from some unrelated section cannot satisfy these.
 */
/**
 * The install documentation, as one blob: the README's own `## Getting started` chapter
 * plus docs/INSTALL.md, which holds the long tail — cache layout, the "agents are
 * missing" procedure, the version matrix, macOS.
 *
 * These assertions are about a CLAIM being documented, not about which file holds
 * it: the product README is split down to something a person can read end to
 * end, and the detail it carries can live one click away. Slicing only the
 * README would let the suite fail on a restructure that lost nothing, and
 * passing for the wrong reason if the claims were quietly deleted from both.
 */
const installChapter = () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8")
  const start = readme.search(/^## Getting started\b/m)
  assert.ok(start !== -1, "README must have a `## Getting started` chapter")
  const rest = readme.slice(start)
  const next = rest.slice(1).search(/^## /m)
  const chapter = next === -1 ? rest : rest.slice(0, next + 1)
  const detail = readFileSync(join(ROOT, "docs", "INSTALL.md"), "utf8")
  return `${chapter}\n\n${detail}`
}

/** Every markdown table row in the install chapter, separator rows dropped. */
const tableRows = (text) =>
  text.split("\n")
    .filter((line) => /^\s*\|.*\|\s*$/.test(line) && !/^\s*\|[\s:|-]+\|\s*$/.test(line))
    .map((line) => line.trim())

/**
 * The rows of the table whose HEADER is about versions, and only that table.
 *
 * Scoping to the table rather than to every row in the chapter is what keeps
 * this honest: the install chapter legitimately carries more than one table (a
 * macOS subsection naming the Linux-only scripts adds one), and a row-by-row
 * rule applied to all of them would either demand "untested" of an unrelated
 * table or -- worse -- be loosened until it stopped biting.
 *
 * Returns { header, rows } so a caller can assert the header is really about
 * versions before trusting anything downstream.
 */
const versionTable = (chapter) => {
  const lines = chapter.split("\n")
  const tables = []
  let current = []
  for (const line of lines) {
    if (/^\s*\|.*\|\s*$/.test(line)) current.push(line.trim())
    else if (current.length) { tables.push(current); current = [] }
  }
  if (current.length) tables.push(current)

  const found = tables.find((rows) => /version/i.test(rows[0] ?? ""))
  assert.ok(found, `the install chapter must carry a table about opencode versions; found headers: ${tables.map((t) => t[0]).join(" / ")}`)
  return { header: found[0], rows: found.slice(1).filter((row) => !/^\s*\|[\s:|-]+\|\s*$/.test(row)) }
}

/**
 * One `###` section of a chapter, located by matching its HEADING against a
 * pattern rather than by exact text. Rewording a heading therefore does not
 * fail a test, but deleting the section does.
 */
const sectionOf = (chapter, headingRe) => {
  const headings = [...chapter.matchAll(/^#{1,3} (.+)$/gm)].map((m) => ({ text: m[1], at: m.index }))
  const found = headings.find((h) => headingRe.test(h.text))
  assert.ok(found, `the install chapter must have a section matching ${headingRe}; found: ${headings.map((h) => h.text).join(" | ")}`)
  const after = chapter.slice(found.at + found.text.length)
  const next = after.search(/^#{1,3} /m)
  return next === -1 ? after : after.slice(0, next)
}

test("[US-15] the getting started is self-contained: install, restart, verify, first use", () => {
  const chapter = installChapter()
  const readme = readFileSync(join(ROOT, "README.md"), "utf8")
  const start = readme.search(/^## Getting started\b/m)
  const rest = readme.slice(start)
  const next = rest.slice(1).search(/^## /m)
  const short = next === -1 ? rest : rest.slice(0, next + 1)

  // The other US-15 docs tests read the README *and* docs/INSTALL.md as one blob,
  // so they keep passing if a claim survives in either file. That is right for a
  // claim, and wrong for the HAPPY PATH: the point of a short getting started is
  // that someone succeeds without clicking through to the troubleshooting page,
  // so the verification step has to be in the chapter itself. This is the guard
  // against that being quietly delegated to a drill-down.
  assert.ok(/opencode agent list/.test(short), "getting started must verify the load itself, not link to a page that does")
  assert.ok(/Restart opencode/i.test(short), "getting started must say to restart, before anything is verified")
  assert.ok(/npm i -g/.test(short), "getting started must still say the global install does not load the plugin")

  // Short means short. A cap, not a taste call: this chapter is the one thing a
  // new user reads, and it regressed into 200 lines of troubleshooting once
  // already by being the only place that detail had.
  const lines = short.split("\n").filter((l) => l.trim()).length
  assert.ok(lines < 90, `getting started must stay short; it is ${lines} non-blank lines`)

  // …and it must not be short by having lost the explanation of WHY the check
  // matters: a silent plugin failure that reads like a broken grep sends people
  // to the wrong page.
  assert.ok(/silent|not tell you|nothing/i.test(short), "getting started must say the failure is silent, or the check reads as optional")
})

/**
 * "does not fix" / "do **not** fix" / "not a fix", emphasis and line-wrapping
 * tolerant. The README hard-wraps and bolds the negation, so a stricter pattern
 * would be a test about formatting rather than about the claim.
 */
const DENIES_A_FIX = /do(?:es)?\s+[*_]*not[*_]*\s+fix|not[*_]*\s+a\s+fix/i

test("[US-15] the README gives a version-agnostic install procedure: verify with `agent list`, find paths with `debug paths`, fall back to `file://`", () => {
  const chapter = installChapter()
  // `assert.ok(regex.test(...))` rather than `assert.match`: the chapter is
  // thousands of characters, and node prints the whole "actual" value on a
  // failed assert.match, which buries the message that explains the failure.
  const has = (re, message) => assert.ok(re.test(chapter), message)

  // The two commands the procedure is built on. Failure mode if either goes:
  // without `agent list` the reader has no way to tell "installed" from
  // "loaded", which is the exact conflation this section exists to stop;
  // without `debug paths` they are back to copying an OS-specific cache path
  // that is wrong on every platform but one.
  has(/opencode agent list/, "the procedure must verify the load with `opencode agent list`")

  // Scoped to the section that introduces the cache location rather than to the
  // whole chapter. The string appears in several places, and a chapter-wide
  // check stays green if the instruction is replaced by a hardcoded path right
  // where the reader first looks for one -- which is the mutation that matters.
  const where = sectionOf(chapter, /where it is installed|cache/i)
  assert.ok(
    /opencode debug paths/.test(where),
    "the section that names the cache location must tell the reader to read it from `opencode debug paths`, not to assume a root",
  )
  assert.ok(
    /illustration|for example|not a path to copy/i.test(where),
    "any literal cache path shown must be marked as an illustration of one platform's layout",
  )

  // The one-line install stays the documented install; the fallback is an
  // addition to it, not a replacement.
  assert.ok(chapter.includes('{ "plugin": ["@lawaty/lacode"] }'), "the bare one-liner must remain the documented install")
  has(/restart/i, "the procedure must tell the reader to restart: nothing here hot-reloads")

  // Two restarts after a cache wipe is a measured behaviour that is easy to
  // lose in a rewrite, and its absence sends people looking for a bug.
  has(/\btwice\b|two restarts/i, "the two-restarts-after-a-cache-wipe behaviour must survive the restructure")

  // Installed-but-dropped and never-installed look identical from outside; the
  // README has to name both or the reader cannot choose a next step.
  has(/populated/i, "the chapter must distinguish a populated cache from an empty one")
  has(/\bempty\b/i, "the failed-install case must be named too, not only the populated one")
  has(/silent/i, "the chapter must say the failure mode is silent")

  // The working configuration, parsed rather than grepped, so a half-written
  // example fails here instead of in a user's config file.
  const block = chapter.match(/```json\n([\s\S]*?)```/g)?.find((fence) => fence.includes("file://"))
  assert.ok(block, "the chapter must show a copy-pasteable config containing the file:// entry")
  const entries = JSON.parse(block.replace(/```json\n|```/g, "")).plugin
  assert.ok(Array.isArray(entries) && entries.length === 2, `both entries are required: ${JSON.stringify(entries)}`)
  assert.equal(entries[0], "@lawaty/lacode", "the bare specifier must stay: it is what creates the cache the file:// entry points into")
  assert.match(entries[1], /^file:\/\/\S*\/@lawaty\/lacode@latest\/node_modules\/@lawaty\/lacode\/dist\/index\.js$/, `the second entry must be a file:// URL into the cached build: ${entries[1]}`)

  // Why the pair is safe. Tolerates emphasis and line wrapping because the
  // README hard-wraps and bolds: a pattern stricter than that would be a test
  // about formatting rather than about the claim.
  has(/(?:cannot|does not|do not)\s+\*{0,2}double-inject/i, "the chapter must say the two-entry config cannot double-inject")

  // And the path must be told to be re-derived, not copied: the example above is
  // one machine's layout and the directory is keyed by specifier version.
  has(/illustration|for example/i, "the example path must be marked as an illustration, not a path to copy")
})

test("[US-15] the README claims nothing about opencode versions it has not measured", () => {
  const chapter = installChapter()
  const { header, rows } = versionTable(chapter)
  const has = (re, message) => assert.ok(re.test(chapter), message)

  // A version table is the secondary path; its absence is what lets an
  // unverified version quietly acquire a row later.
  assert.match(header, /version/i, "the table must be about versions")
  assert.ok(rows.length >= 2, `the version table must have a row per version, found ${rows.length}`)

  // The real invariant, row by row: a row naming a measured version says so,
  // and EVERY other row says it is unknown. The failure mode is the specific
  // lie this restructure exists to prevent -- a row reading "1.18.36 | Yes |
  // No" would pass a naive "does the README mention a version table" check and
  // is exactly the claim being banned.
  const measured = []
  for (const row of rows) {
    if (/\b1\.18\.35\b/.test(row)) {
      measured.push(row)
      assert.match(row, /verified|measured/i, `the 1.18.35 row must record that it was measured, got: ${row}`)
      continue
    }
    assert.match(row, /untested|unknown/i, `no row may claim behaviour for an unmeasured version, got: ${row}`)
  }
  assert.ok(measured.length > 0, "the measured version must still have a row of its own")

  // The evidence cell has to stay honest about what "verified" means there:
  // installs-then-drops, not "does not work" in general.
  const verified = measured.join(" ")
  assert.ok(/install[^|]*silently|silently[^|]*drop/i.test(verified), `the 1.18.35 row must say it installs then drops, got: ${verified}`)

  // And the table must not stand in for the procedure: an unlisted version is
  // the common case, so the document has to route the reader onward.
  has(/not the one measured|not listed|not in the table|follow the procedure/i, "the chapter must tell an unlisted-version reader to follow the procedure instead of the table")
})

test("[US-15] the README documents macOS support, and keeps the Linux-only tooling marked Linux-only", () => {
  const chapter = installChapter()

  // Located by a heading MATCHING /macos/i rather than by exact text: any
  // wording of the heading counts, but deleting the section does not.
  const section = sectionOf(chapter, /macos/i)

  // How notifications get delivered on a Mac, which must not be silently
  // dropped.
  assert.match(section, /osascript/, "the macOS section must name the notification channel it uses")
  assert.match(section, /terminal-notifier/, "the macOS section must name the fallback channel")

  // No asserted cache path. This is the assertion that matters most here: the
  // macOS cache root is genuinely unknown, so a doc that "helpfully" writes
  // ~/Library/Caches is asserting something unmeasured, and the failure mode is
  // a reader building a file:// entry from a guess.
  assert.ok(!/\/Library\/Caches/.test(section), "the macOS section must not assert a cache path: where macOS keeps it is not known, it is read from `opencode debug paths`")
  assert.ok(!/~?\/?\.cache\//.test(section), "the macOS section must not assert a Linux-style cache path either")
  assert.match(section, /opencode debug paths/, "the macOS section must point at `opencode debug paths` for paths")

  // The tunnel tooling is Linux-server-only, and implying otherwise sends a Mac
  // user debugging an ssh script that was never meant to run there.
  assert.match(section, /Linux-only|Linux only/i, "the macOS section must mark the remote/tunnel tooling as Linux-only")
  for (const script of ["oc-sync", "oc-notify-receiver"]) {
    assert.ok(section.includes(script), `the macOS section must name ${script} so the exclusion is concrete`)
  }
})

test("[US-15] the README still says `main`/`exports[\"./server\"]` are forward-compat metadata and not a 1.18.35 fix", () => {
  const chapter = installChapter()

  assert.match(chapter, /exports\["\.\/server"\]|exports\[\"\.\/server\"\]/, "the README must still discuss the `./server` entry point")
  assert.match(chapter, /forward[- ]compat/i, "the README must still frame those fields as forward-compatibility metadata")

  // Scoped to the paragraph that names them, so a disclaimer elsewhere cannot
  // cover an affirmative claim here. Failure mode if dropped: someone reads the
  // manifest fields as a supported fix for the one version we measured broken,
  // which is the specific belief US-15 records as tested-and-false.
  const paragraphs = chapter.split(/\n{2,}/).filter((p) => /exports\["\.\/server"\]/.test(p))
  assert.ok(paragraphs.length > 0, "no paragraph in the install chapter discusses `exports[\"./server\"]`")
  for (const p of paragraphs) {
    assert.match(p, DENIES_A_FIX, `the paragraph naming exports["./server"] must deny that it fixes 1.18.35: ${p.slice(0, 120)}`)
    assert.match(p, /1\.18\.35/, `the denial must name the version it does not fix: ${p.slice(0, 120)}`)
  }
})

// ---------------------------------------------------------------------------
// US-15 -- the injected set is COMPLETE, not merely present
//
// Both of these were found by diffing the injected agent set against the
// author's own working config: the keys were there, so "the agent exists" tests
// passed while the setup a client actually gets was quietly incomplete.
//
// ---------------------------------------------------------------------------

test("[US-16] a user-defined agent of the same name is left byte-identical", async () => {
  const mine = { description: "MY explorer", mode: "subagent", prompt: "MY PROMPT", permission: { read: "allow" }, temperature: 0.9 }
  const stub = stubInput()
  const { default: LaCode } = await import(join(ROOT, "src", "index.ts"))
  const hooks = await LaCode(stub.input)
  const cfg = { agent: { "explore": { ...mine } } }
  await hooks.config(cfg)

  assert.deepEqual(cfg.agent["explore"], mine, "a user's agent must survive injection untouched")
  assert.equal(cfg.agent["explore"].prompt, "MY PROMPT", "not even a prompt may be patched")

  // Every other agent was still added, so a merge never means "give up".
  assert.ok(cfg.agent["implement"], "the rest of the set must still be injected")
  assert.ok(stub.text().some((line) => line.includes("kept")), "the skip must be reported once")
  await hooks.dispose()
})

test("[US-16] a user-defined command of the same name is left byte-identical", async () => {
  const mine = { template: "MY UPDATE", description: "mine", agent: "build" }
  const stub = stubInput()
  const { default: LaCode } = await import(join(ROOT, "src", "index.ts"))
  const hooks = await LaCode(stub.input)
  const cfg = { command: { "context-update": { ...mine } } }
  await hooks.config(cfg)

  assert.deepEqual(cfg.command["context-update"], mine, "a user's command must survive untouched")
  assert.ok(cfg.command["context-init"], "the commands nobody claimed must still be added")
  await hooks.dispose()
})

test("[US-16] a merge preserves every pre-existing key in the file across a round trip", async () => {
  // The user's config is not only agents and commands: theme, mcp servers, and
  // plugin options must come out the far side untouched, including nested ones.
  const original = {
    $schema: "https://opencode.ai/config.json",
    theme: "tokyonight",
    model: "anthropic/claude-opus-4-1",
    small_model: "anthropic/claude-haiku-4-5",
    autoupdate: false,
    mcp: { playwright: { type: "local", command: ["npx", "playwright-mcp"], enabled: true } },
    permission: { edit: "ask", bash: { "*": "ask", "git status": "allow" } },
    plugin: [["some-other-plugin", { key: "value" }]],
    agent: { mine: { model: "a/b", permission: { read: "allow" } } },
    command: { mine: { template: "t" } },
    instructions: ["my own standing rule"],
    keybind: { "ctrl+s": "save" },
  }
  const stub = stubInput()
  const { default: LaCode } = await import(join(ROOT, "src", "index.ts"))
  const hooks = await LaCode(stub.input)

  // The round trip a real install performs: parse, inject, write back, re-read.
  const cfg = JSON.parse(JSON.stringify(original))
  await hooks.config(cfg)
  const written = `${JSON.stringify(cfg, null, 2)}\n`
  const reread = JSON.parse(written)

  for (const key of Object.keys(original)) {
    if (key === "agent" || key === "command" || key === "instructions") continue // asserted separately below
    assert.deepEqual(reread[key], original[key], `pre-existing key "${key}" must survive the round trip unchanged`)
  }
  assert.deepEqual(reread.agent.mine, original.agent.mine, "a pre-existing agent must survive byte-identically")
  assert.deepEqual(reread.command.mine, original.command.mine, "a pre-existing command must survive byte-identically")
  assert.deepEqual(reread.instructions, original.instructions, "the plugin must not inject any standing instruction — the client's own instructions survive untouched")
  await hooks.dispose()
})

test("[US-16] merging twice in a row produces an identical result", async () => {
  const first = { agent: { mine: { prompt: "mine" } }, theme: "dark" }
  const stub = stubInput()
  const { default: LaCode } = await import(join(ROOT, "src", "index.ts"))

  const hooks = await LaCode(stub.input)
  const cfg = JSON.parse(JSON.stringify(first))
  await hooks.config(cfg)
  const afterOne = JSON.stringify(cfg)
  await hooks.config(cfg)
  const afterTwo = JSON.stringify(cfg)
  await hooks.dispose()

  assert.equal(afterTwo, afterOne, "a second merge must change nothing")

  // And the same, across a fresh process-shaped boot, so "install twice" is safe.
  const stub2 = stubInput()
  const again = await LaCode(stub2.input)
  const cfg2 = JSON.parse(JSON.stringify(first))
  await again.config(cfg2)
  await again.config(cfg2)
  await again.dispose()
  assert.equal(JSON.stringify(cfg2), afterOne, "a second boot must converge on the same config")
})

// ---------------------------------------------------------------------------
// US-17 -- the single off switch
// ---------------------------------------------------------------------------

test("[US-17] with the off switch set, nothing at all is injected", async () => {
  const stub = stubInput()
  const { default: LaCode } = await import(join(ROOT, "src", "index.ts"))
  const hooks = await LaCode(stub.input, { enabled: false })
  const cfg = { agent: { mine: { prompt: "mine" } }, command: { mine: { template: "t" } } }
  await hooks.config(cfg)

  assert.deepEqual(Object.keys(cfg.agent), ["mine"], "no agent may be injected")
  assert.deepEqual(Object.keys(cfg.command), ["mine"], "no command may be injected")
  assert.equal(cfg.instructions, undefined, "no standing rule may be injected")
  await hooks.dispose()
})

test("[US-17] with the off switch set, the bootstrap makes no writes at all", async () => {
  // "Off" means off. Not "off but it still creates a config directory", which
  // is the shape a half-wired switch takes.
  const dir = await installedPackage()
  const home = scratch("off-home-")
  const before = new Set(existing(home))

  await withHome(home, async () => {
    const { hooks } = await bootFrom(dir, { enabled: false })
    await hooks.config({})
    await hooks.event({ event: { type: "session.status", properties: { sessionID: "s", status: { type: "busy" } } } })
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s" } } })
    await hooks.dispose()
  })

  assert.ok(!existsSync(join(home, ".config", "lacode")), "the off switch must not create the user config directory")
  assert.deepEqual([...existing(home)].sort(), [...before].sort(), `the off switch must write nothing at all, found: ${existing(home).join(", ")}`)
})

test("[US-17] with the off switch unset, behaviour is otherwise identical to enabling", async () => {
  // The claim is not "disabling changes something" but "disabling changes ONLY
  // this", so the enabled and explicitly-enabled results must match exactly,
  // and the disabled result must differ by exactly the injected keys.
  const stub = stubInput()
  const { default: LaCode } = await import(join(ROOT, "src", "index.ts"))

  const unset = await LaCode(stub.input, {})
  const cfgUnset = {}
  await unset.config(cfgUnset)
  await unset.dispose()

  const explicit = await LaCode(stub.input, { enabled: true })
  const cfgExplicit = {}
  await explicit.config(cfgExplicit)
  await explicit.dispose()

  assert.equal(JSON.stringify(cfgUnset), JSON.stringify(cfgExplicit), "unset and enabled must be the same boot")

  const disabled = await LaCode(stub.input, { enabled: false })
  const cfgDisabled = {}
  await disabled.config(cfgDisabled)
  await disabled.dispose()

  assert.equal(JSON.stringify(cfgDisabled), "{}", "the off switch must be the only difference")
  assert.ok(Object.keys(cfgUnset.agent).length > 0, "control: the enabled boot really does inject agents")
})

// ---------------------------------------------------------------------------
// US-24 -- the tool grant is DOCUMENTED, not injected
//
// LaCode must not inject `tools: { "playwright_*": true }` on the four
// exploration and implementation tiers: a grant there cannot rescue a user who
// has Playwright plus a global `"tools": { "playwright_*": false }`.
//
// The grant cannot work. opencode folds an agent's `tools` into its permission
// list while DECODING the config, before any plugin runs; a plugin's `config`
// hook mutates the already-decoded object, so the fold never re-runs and an
// injected value is read by nothing. Verified on opencode 1.18.34/1.18.35 with
// `opencode debug agent explore`: the same grant written in the USER's own
// config produces two `playwright_*` entries (deny, then allow -- last wins),
// while a plugin-injected one produces only the deny.
//
// These tests pin the LIMITATION itself, so the dead grant cannot be quietly
// reintroduced on the belief that it is merely missing.
// ---------------------------------------------------------------------------

test("[US-24] no injected agent carries a `tools` grant: the host folds agent.tools before the config hook runs, so an injected one is inert", async () => {
  const stub = stubInput()
  const { default: LaCode } = await import(join(ROOT, "src", "index.ts"))
  const hooks = await LaCode(stub.input)
  // The author's own config shape: a global deny on the browser namespace.
  const cfg = { tools: { "playwright_*": false } }
  await hooks.config(cfg)

  const names = Object.keys(cfg.agent)
  assert.ok(names.length > 0, "control: agents really are injected")
  for (const name of names) {
    assert.ok(!("tools" in cfg.agent[name]), `${name} must not carry a tools field -- it is folded at load time and never read`)
  }

  // The tiers the dead grant targeted are named explicitly, so removing the
  // test above cannot quietly remove the check along with the field.
  for (const name of ["explore", "implement"]) {
    assert.equal(cfg.agent[name]?.tools, undefined, `${name} is the tier the phantom grant targeted`)
  }
  // ...and so is every hidden pool variant, which inherited it from its base.
  for (const name of ["explore-1", "explore-4", "implement-1", "implement-4"]) {
    assert.equal(cfg.agent[name]?.tools, undefined, `${name} inherited the phantom grant from its base`)
  }
  await hooks.dispose()
})

test("[US-24] removing the tools field removed nothing else: every agent field the host reads after the hook is still injected", async () => {
  const stub = stubInput()
  const hooks = await bootLaCode(stub)
  const cfg = {}
  await hooks.config(cfg)

  // These are exactly the fields opencode's post-hook agent assembly loop reads.
  // If one of them ever goes missing the grant removal has broken something real.
  for (const name of Object.keys(cfg.agent)) {
    const def = cfg.agent[name]
    assert.equal(typeof def.description, "string", `${name} must carry a description`)
    assert.equal(typeof def.prompt, "string", `${name} must carry a prompt`)
    assert.equal(typeof def.permission, "object", `${name} must carry a permission block`)
    assert.equal(typeof def.mode, "string", `${name} must carry a mode`)
    assert.equal(typeof def.temperature, "number", `${name} must carry a temperature`)
  }
  // `hidden` is the one field only some agents carry, so it is checked on the
  // pool variants specifically rather than on every agent.
  for (const name of ["explore-1", "implement-4", "context-2"]) {
    assert.equal(cfg.agent[name]?.hidden, true, `${name} must stay hidden`)
  }
  await hooks.dispose()
})

test("[US-24] the limitation is documented for users: README states it above the injection list and shows the config that actually works", async () => {
  // The warning and the injection list both moved into docs/CONFIGURATION.md,
  // together and in that order. Read the README alongside it: the assertions
  // below are about the claim being documented ahead of the list, not about
  // which file carries it.
  const readme = `${readFileSync(join(ROOT, "README.md"), "utf8")}\n\n${readFileSync(join(ROOT, "docs", "CONFIGURATION.md"), "utf8")}`

  // Prominent, not buried: the warning heading appears BEFORE "What gets
  // injected", so a reader meets it before the list of what the plugin provides.
  const warningAt = readme.indexOf("Per-agent tool grants must be in your own config")
  const injectedAt = readme.indexOf("## What gets injected")
  assert.ok(warningAt !== -1, `the docs must carry the tool-grant warning; found none:\n${readme}`)
  assert.ok(injectedAt !== -1, "the docs must still have an injection section")
  assert.ok(warningAt < injectedAt, "the warning must come BEFORE the injection list, not after it")

  // It must say the thing that is actually true, and not the rejected claim.
  assert.match(readme, /config-load\s+time/, "the README must give the load-time-folding reason, or the grant gets re-added")
  assert.match(readme, /cannot grant tools to its agents/, "the README must state plainly that the plugin cannot do this")
  assert.ok(
    !/carry `tools: \{"playwright_\*": true\}`/.test(readme),
    "README must not still claim the tiers carry the grant",
  )

  // And a minimal example the reader can paste, naming all four tiers plus the
  // global deny it exists to work around.
  //
  // The example is looked for INSIDE the warning section, not anywhere in the
  // README: the README's first ```jsonc block is the plugin-options tuple under
  // "Configuration", and matching that would assert the fix lives in an
  // unrelated place. Scoping the search to the prose that explains the problem
  // is also what makes this an assertion about placement -- an example parked
  // below "What gets injected", away from the reason, fails here.
  const section = readme.slice(warningAt, injectedAt)
  assert.ok(section.length > 0, "the warning section must not be empty")
  const example = section.match(/```jsonc\n([\s\S]*?)```/)
  assert.ok(example, "the warning section must show a copy-pasteable example next to the reason")
  assert.match(example[1], /"playwright_\*": false/, "the example must show the global deny being worked around")
  for (const tier of ["explore", "implement"]) {
    assert.ok(example[1].includes(`"${tier}"`), `the example must grant the browser tools to ${tier}`)
  }
})

test("[US-24] the source records why the grant is absent, so a future reader does not re-add it", async () => {
  const source = readFileSync(join(ROOT, "src", "agents.ts"), "utf8")

  // The header must name the mechanism, not just the conclusion.
  assert.match(source, /schema transform/, "agents.ts must cite the AgentConfig decode that folds tools")
  assert.match(source, /visibleTools/, "agents.ts must name the runtime gate that never reads agent.tools")

  // And the code itself must not have crept back. The header comment is allowed
  // to NAME the playwright namespace -- it has to, to explain the scenario --
  // so the check is for an actual `tools:` key in an agent literal, not for the
  // string. The agent literals in this file use QUOTED keys, so both spellings
  // are matched; the unquoted-only form misses a `"tools": {` re-introduction.
  // The authoritative check remains the injected config in the first test, which
  // catches the grant however it is spelled.
  assert.ok(!/BROWSER_GRANT/.test(source), "the BROWSER_GRANT constant must not come back")
  assert.ok(!/tools\??:\s*Record<string, boolean>/.test(source), "the AgentDef.tools field must not come back")
  assert.ok(!/^\s+"?tools"?:\s*\{/m.test(source), "no agent literal may carry a tools grant")
})

