import assert from "node:assert/strict"
import { test } from "node:test"
import { deriveProjectVocabulary, parseVocabMd } from "../../../../src/contexts/voice-vocabulary/infrastructure/project-vocabulary-reader.ts"

// Serve file contents by basename; missing files resolve to null, like the
// default fs wrapper does for ENOENT.
const reader = (files) => async (path) => {
  const name = path.split(/[\\/]/).pop()
  return Object.prototype.hasOwnProperty.call(files, name) ? files[name] : null
}

test("package.json deps include scoped names and all four dep groups", async () => {
  const files = {
    "package.json": JSON.stringify({
      name: "my-app",
      dependencies: { react: "^18.0.0", "@types/node": "^20.0.0" },
      devDependencies: { vite: "^5.0.0" },
      peerDependencies: { "peer-lib": "1.x" },
      optionalDependencies: { fsevents: "~2.3.0" },
    }),
  }
  const out = await deriveProjectVocabulary({ root: "/projects/my-app", readFile: reader(files) })
  assert.deepEqual(out, ["my-app", "react", "node", "vite", "peer-lib", "fsevents"])
})

test("scoped npm names contribute both scope and package", async () => {
  const files = {
    "package.json": JSON.stringify({
      name: "scopedproj",
      dependencies: { "@opencode-ai/plugin": "1.0.0", "@vercel/next": "14.0.0" },
    }),
  }
  const out = await deriveProjectVocabulary({ root: "/work/scopedproj", readFile: reader(files) })
  assert.ok(out.includes("opencode-ai"), "scope opencode-ai should be present")
  assert.ok(out.includes("vercel"), "scope vercel should be present")
  assert.ok(out.includes("next"), "package next should be present")
  assert.ok(!out.includes("plugin"), "generic package plugin should be filtered")
})

test("generic package/module words are filtered", async () => {
  const files = {
    "package.json": JSON.stringify({
      name: "genericproj",
      dependencies: {
        core: "1", types: "1", parser: "1", utils: "1", config: "1",
        client: "1", server: "1", serde: "1",
      },
    }),
  }
  const out = await deriveProjectVocabulary({ root: "/work/genericproj", readFile: reader(files) })
  for (const word of ["core", "types", "parser", "utils", "config", "client", "server"]) {
    assert.ok(!out.includes(word), `generic word ${word} should be filtered`)
  }
  assert.ok(out.includes("serde"), "a real package name should survive")
})

test("go.mod single-line and block requires", async () => {
  const files = {
    "go.mod": [
      "module github.com/acme/servicecore",
      "",
      "require github.com/gin-gonic/gin v1.9.1",
      "require (",
      "\tgithub.com/spf13/cobra v1.7.0 // indirect",
      "\tgolang.org/x/text v0.10.0",
      ")",
      "",
    ].join("\n"),
  }
  const out = await deriveProjectVocabulary({ root: "/work/servicecore", readFile: reader(files) })
  assert.deepEqual(out, ["servicecore", "gin", "cobra", "text"])
})

test("Cargo.toml package name and dependency keys", async () => {
  const files = {
    "Cargo.toml": [
      "[package]",
      'name = "mycli"',
      'version = "0.1.0"',
      "",
      "[dependencies]",
      'serde = "1.0"',
      'tokio = { version = "1", features = ["full"] }',
      "",
      "[dev-dependencies]",
      'pretty_assertions = "1.0"',
      "",
    ].join("\n"),
  }
  const out = await deriveProjectVocabulary({ root: "/work/mycli", readFile: reader(files) })
  assert.deepEqual(out, ["mycli", "serde", "tokio", "pretty_assertions"])
})

test("pyproject.toml project name, dependency array and poetry keys", async () => {
  const files = {
    "pyproject.toml": [
      "[project]",
      'name = "data-tool"',
      "dependencies = [",
      '  "requests>=2.28",',
      '  "numpy",',
      '  "pandas[performance] ~= 2.0",',
      "]",
      "",
      "[tool.poetry.dependencies]",
      'python = "^3.10"',
      'click = "^8.0"',
      "",
    ].join("\n"),
  }
  const out = await deriveProjectVocabulary({ root: "/work/data-tool", readFile: reader(files) })
  assert.deepEqual(out, ["data-tool", "requests", "numpy", "pandas", "python", "click"])
})

test("pyproject.toml single-line dependency array", async () => {
  const files = {
    "pyproject.toml": [
      "[project]",
      'name = "oneline"',
      'dependencies = ["httpx>=0.24", "uvicorn"]',
      "",
    ].join("\n"),
  }
  const out = await deriveProjectVocabulary({ root: "/work/oneline", readFile: reader(files) })
  assert.deepEqual(out, ["oneline", "httpx", "uvicorn"])
})

test("requirements.txt package names before version operators", async () => {
  const files = {
    "requirements.txt": [
      "# generated",
      "flask==2.3.2",
      "Django>=4.0",
      "requests[socks] ~= 2.28",
      "numpy",
      "",
    ].join("\n"),
  }
  const out = await deriveProjectVocabulary({ root: "/work/reqproj", readFile: reader(files) })
  assert.deepEqual(out, ["reqproj", "flask", "Django", "requests", "numpy"])
})

test("Gemfile gem names", async () => {
  const files = {
    Gemfile: [
      'source "https://rubygems.org"',
      'gem "rails", "~> 7.0"',
      "gem 'rspec'",
      'gem "sidekiq"',
      "",
    ].join("\n"),
  }
  const out = await deriveProjectVocabulary({ root: "/work/gemproj", readFile: reader(files) })
  assert.deepEqual(out, ["gemproj", "rails", "rspec", "sidekiq"])
})

test("folder name only when no manifest is present", async () => {
  const out = await deriveProjectVocabulary({ root: "/work/standalone-app", readFile: reader({}) })
  assert.deepEqual(out, ["standalone-app"])
})

test("filters junk, dedupes case-insensitively, preserves first case", async () => {
  const files = {
    "package.json": JSON.stringify({
      name: "CapApp",
      dependencies: {
        Alpha: "1.0.0",
        alpha: "2.0.0",
        the: "1",
        x: "1",
        "12345": "1",
        "1.2.3": "1",
        Beta: "1",
        Gamma: "1",
      },
    }),
  }
  const out = await deriveProjectVocabulary({ root: "/work/CapApp", readFile: reader(files) })
  assert.deepEqual(out, ["CapApp", "Alpha", "Beta", "Gamma"])
})

test("caps the result at maxTerms", async () => {
  const files = {
    "package.json": JSON.stringify({
      name: "CapApp",
      dependencies: { Alpha: "1", Beta: "1", Gamma: "1", Delta: "1" },
    }),
  }
  const out = await deriveProjectVocabulary({ root: "/work/CapApp", readFile: reader(files), maxTerms: 2 })
  assert.deepEqual(out, ["CapApp", "Alpha"])
})

test("a rejecting readFile does not throw", async () => {
  const out = await deriveProjectVocabulary({
    root: "/work/quiet",
    readFile: async () => {
      throw new Error("disk on fire")
    },
  })
  assert.deepEqual(out, ["quiet"])
})

test("a parse failure skips only that source", async () => {
  const files = {
    "package.json": "{ not json",
    "go.mod": "module github.com/acme/partial\nrequire github.com/x/ytool v1.0.0\n",
  }
  const out = await deriveProjectVocabulary({ root: "/work/partial", readFile: reader(files) })
  assert.deepEqual(out, ["partial", "ytool"])
})

test("default readFile degrades to null on missing files", async () => {
  const out = await deriveProjectVocabulary({ root: "/definitely/not/here/xyzproj" })
  assert.deepEqual(out, ["xyzproj"])
})

// --- .lacode/context/vocab.md precedence ---------------------------------

test("vocab.md terms win and manifests are ignored", async () => {
  const files = {
    "vocab.md": ["# Vocabulary", "- Kubernetes", "- Terraform", "- GraphQL"].join("\n"),
    "package.json": JSON.stringify({ name: "ignored", dependencies: { react: "1" } }),
  }
  const out = await deriveProjectVocabulary({ root: "/work/vocabproj", readFile: reader(files) })
  assert.deepEqual(out, ["Kubernetes", "Terraform", "GraphQL", "vocabproj"])
  assert.ok(!out.includes("react"), "manifest terms must not leak into the vocab path")
})

test("vocab.md absent falls back to manifest derivation", async () => {
  const files = {
    "package.json": JSON.stringify({ name: "manifestproj", dependencies: { react: "1" } }),
  }
  const out = await deriveProjectVocabulary({ root: "/work/manifestproj", readFile: reader(files) })
  assert.deepEqual(out, ["manifestproj", "react"])
})

test("empty, malformed and heading-only vocab.md falls back to manifests", async () => {
  const manifest = JSON.stringify({ name: "fallbackproj", dependencies: { redis: "1" } })
  const cases = [
    "",
    "   \n\n",
    "# Vocabulary\n\nJust prose, no bullets.\n",
    "not a bullet\n- \n",
    "- the\n- x\n", // bullets that all fail passes()
  ]
  for (const vocab of cases) {
    const out = await deriveProjectVocabulary({
      root: "/work/fallbackproj",
      readFile: reader({ "vocab.md": vocab, "package.json": manifest }),
    })
    assert.deepEqual(out, ["fallbackproj", "redis"], `vocab ${JSON.stringify(vocab)} should fall back`)
  }
})

test("vocab.md bullets trim backticks, quotes and indentation; non-bullets ignored", async () => {
  const vocab = [
    "# Project vocabulary",
    "",
    "Some prose that is not a bullet.",
    "  -   `Kubernetes`   ",
    "\t- \"Terraform\"",
    "- 'GraphQL'",
    "-   Prometheus  ",
    "<!-- a comment -->",
    "* not a dash bullet",
  ].join("\n")
  const out = await deriveProjectVocabulary({ root: "/work/vocabproj", readFile: reader({ "vocab.md": vocab }) })
  assert.deepEqual(out, ["Kubernetes", "Terraform", "GraphQL", "Prometheus", "vocabproj"])
})

test("vocab.md terms are filtered, deduped case-insensitively and capped", async () => {
  const vocab = [
    "- Alpha", "- alpha", "- ALPHA", "- the", "- x", "- Beta", "- Gamma", "- Delta",
  ].join("\n")
  const out = await deriveProjectVocabulary({
    root: "/work/CapApp",
    readFile: reader({ "vocab.md": vocab }),
    maxTerms: 2,
  })
  assert.deepEqual(out, ["Alpha", "Beta"])
})

test("a vocab.md term matching the basename case-insensitively is not duplicated", async () => {
  const vocab = ["- alpha", "- Beta"].join("\n")
  const out = await deriveProjectVocabulary({ root: "/work/Alpha", readFile: reader({ "vocab.md": vocab }) })
  assert.deepEqual(out, ["alpha", "Beta"])
})

test("vocab.md terms keep slashes and scopes as written", async () => {
  const vocab = ["- github.com/acme/tool", "- @scope/pkg"].join("\n")
  const out = await deriveProjectVocabulary({ root: "/work/verbatim", readFile: reader({ "vocab.md": vocab }) })
  assert.deepEqual(out, ["github.com/acme/tool", "@scope/pkg", "verbatim"])
})


test("legacy-only .opencode/context vocab.md is read when .lacode/context is absent", async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = mkdtempSync(join(tmpdir(), "lacode-vocab-legacy-"))
  try {
    mkdirSync(join(root, ".opencode", "context"), { recursive: true })
    writeFileSync(join(root, ".opencode", "context", "vocab.md"), ["# Vocabulary", "- Kubernetes", "- Terraform"].join("\n"))
    // A manifest exists too; curated legacy vocab must still win.
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ignored", dependencies: { react: "1" } }))

    const out = await deriveProjectVocabulary({ root })
    // Curated legacy vocab wins over manifest fallback.
    assert.deepEqual(out, ["Kubernetes", "Terraform", root.split(/[\\/]/).pop()])
    assert.ok(!out.includes("react"), "manifest terms must not leak when legacy vocab exists")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("parseVocabMd keeps terms verbatim and ignores non-bullets", async () => {
  const text = ["# Heading", "- github.com/acme/tool", "- @scope/pkg", "plain prose", "- `Quoted`"].join("\n")
  assert.deepEqual(parseVocabMd(text, 40), ["github.com/acme/tool", "@scope/pkg", "Quoted"])
  assert.deepEqual(parseVocabMd(text, 2), ["github.com/acme/tool", "@scope/pkg"])
})

test("a readFile that rejects for vocab.md falls back without throwing", async () => {
  const out = await deriveProjectVocabulary({
    root: "/work/quiet",
    readFile: async (path) => {
      if (path.endsWith("vocab.md")) throw new Error("disk on fire")
      if (path.endsWith("package.json")) return JSON.stringify({ name: "quiet", dependencies: { redis: "1" } })
      return null
    },
  })
  assert.deepEqual(out, ["quiet", "redis"])
})
