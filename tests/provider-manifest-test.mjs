import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve, dirname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { spawnSync } from "node:child_process"

import {
  loadManifest,
  getProvider,
  statusAliasesFor,
  quotaClassFor,
  SESSION_PROVIDERS,
  FREE_ONLY_PROVIDERS,
  RESERVE_PROVIDER,
  MEMBER_ONLY_ALIAS_PROVIDERS,
  SHARED_PROVIDER_BUCKETS,
  PER_MODEL_PROVIDERS,
  PROVIDER_HEADERS,
} from "../scripts/provider-manifest.mjs"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

test("provider-manifest.mjs stays Node-12/ES2019-safe (no node: imports, no ?? / ?.)", () => {
  const source = readFileSync(join(repoRoot, "scripts", "provider-manifest.mjs"), "utf8")
  assert.equal(/\bfrom\s+["']node:/.test(source), false, "node: specifiers are not allowed")
  assert.equal(source.includes("??"), false, "nullish coalescing is not allowed")
  assert.equal(source.includes("?."), false, "optional chaining is not allowed")
})

test("derived constants match old literals", () => {
  assert.deepEqual([...SESSION_PROVIDERS].sort(), ["opencode", "opencode-go"])
  assert.deepEqual([...FREE_ONLY_PROVIDERS].sort(), ["opencode", "opencode-go"])
  assert.equal(RESERVE_PROVIDER, "opencode-go")

  // pool-selection literals were: new Set(["console-openrouter", "cloudflare-ai-gateway"])
  assert.deepEqual([...MEMBER_ONLY_ALIAS_PROVIDERS].sort(), ["cloudflare-ai-gateway", "console-openrouter"])
  // pool-selection literals were: { opencode: "opencode" } and new Set(["opencode-go"])
  assert.deepEqual(SHARED_PROVIDER_BUCKETS, {
    "cerebras": "cerebras",
    "cloudflare-workers-ai": "cloudflare-workers-ai",
    "mistral": "mistral",
    "opencode": "opencode",
    "openrouter": "openrouter",
    "sambanova": "sambanova",
  })
  assert.deepEqual([...PER_MODEL_PROVIDERS].sort(), ["google", "groq", "opencode-go"])
})

test("getProvider and header values match current code", () => {
  const openrouter = getProvider("openrouter")
  assert.ok(openrouter)
  assert.equal(openrouter.probeKind, "direct")
  assert.deepEqual(openrouter.headers, {
    "HTTP-Referer": "https://opencode.ai",
    "X-Title": "LaCode score",
  })
  assert.deepEqual(PROVIDER_HEADERS.openrouter, {
    "HTTP-Referer": "https://opencode.ai",
    "X-Title": "LaCode score",
  })

  const go = getProvider("opencode-go")
  assert.ok(go)
  assert.equal(go.session, true)
  assert.equal(go.freeOnly, true)
  assert.equal(go.reserve, true)
  assert.equal(go.policy.perModel, true)

  const zen = getProvider("opencode")
  assert.ok(zen)
  assert.equal(zen.policy.sharedBucket, "opencode")
  assert.equal(getProvider("does-not-exist"), null)
  assert.equal(statusAliasesFor("opencode"), null)
})

test("quotaClassFor returns normal for explicit normal providers and small otherwise", () => {
  assert.equal(quotaClassFor("google"), "normal")
  assert.equal(quotaClassFor("groq"), "normal")
  assert.equal(quotaClassFor("opencode-go"), "normal")

  assert.equal(quotaClassFor("mistral"), "small")
  assert.equal(quotaClassFor("openrouter"), "small")
  assert.equal(quotaClassFor("cloudflare-workers-ai"), "small")
  assert.equal(quotaClassFor("does-not-exist"), "small")

  // shared bucket/per-model sets still work
  assert.deepEqual(SHARED_PROVIDER_BUCKETS.opencode, "opencode")
  assert.equal(PER_MODEL_PROVIDERS.has("opencode-go"), true)
})

test("overlay merge works using a temp dir and does not touch real home", () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-manifest-"))
  try {
    const overlay = {
      version: 1,
      providers: {
        openrouter: {
          headers: { "X-Title": "Override Title" },
          policy: { memberOnlyAlias: false },
        },
        "new-provider": {
          probeKind: "direct",
          keySource: "auth:new-provider",
          freeOnly: true,
        },
      },
    }
    writeFileSync(join(dir, "10-overlay.json"), JSON.stringify(overlay), "utf8")

    const manifest = loadManifest(dir)
    const openrouter = getProvider("openrouter", manifest)
    assert.deepEqual(openrouter.headers, {
      "HTTP-Referer": "https://opencode.ai",
      "X-Title": "Override Title",
    })
    // existing fields preserved
    assert.equal(openrouter.probeKind, "direct")
    assert.equal(getProvider("new-provider", manifest).freeOnly, true)
    // defaults still present
    assert.equal(getProvider("opencode-go", manifest).reserve, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("malformed/missing overlay is ignored without throwing", () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-manifest-bad-"))
  try {
    writeFileSync(join(dir, "bad.json"), "{not json", "utf8")
    writeFileSync(join(dir, "also-bad.json"), JSON.stringify({ providers: "nope" }), "utf8")
    const manifest = loadManifest(dir)
    assert.equal(getProvider("opencode-go", manifest).reserve, true)
    assert.deepEqual(getProvider("openrouter", manifest).headers["X-Title"], "LaCode score")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("missing default manifest falls back to built-in defaults without throwing", () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-manifest-fallback-"))
  try {
    // Copy module to temp location but do NOT provide providers/manifest.json.
    const scriptsDir = join(dir, "scripts")
    const providersDir = join(dir, "providers")
    mkdirSync(scriptsDir, { recursive: true })
    mkdirSync(providersDir, { recursive: true })
    cpSync(join(repoRoot, "scripts", "provider-manifest.mjs"), join(scriptsDir, "provider-manifest.mjs"))

    const modUrl = pathToFileURL(join(scriptsDir, "provider-manifest.mjs")).href
    const code = `
      import { SESSION_PROVIDERS, FREE_ONLY_PROVIDERS, RESERVE_PROVIDER, PROVIDER_HEADERS, MEMBER_ONLY_ALIAS_PROVIDERS, SHARED_PROVIDER_BUCKETS, PER_MODEL_PROVIDERS } from ${JSON.stringify(modUrl)}
      console.log(JSON.stringify({
        session: [...SESSION_PROVIDERS].sort(),
        freeOnly: [...FREE_ONLY_PROVIDERS].sort(),
        reserve: RESERVE_PROVIDER,
        openrouterTitle: PROVIDER_HEADERS.openrouter?.["X-Title"] ?? null,
        aliases: [...MEMBER_ONLY_ALIAS_PROVIDERS].sort(),
        shared: SHARED_PROVIDER_BUCKETS,
        perModel: [...PER_MODEL_PROVIDERS].sort(),
      }))
    `
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      cwd: dir,
      env: { ...process.env, HOME: dir },
      encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const data = JSON.parse(result.stdout.trim())
    assert.deepEqual(data.session, ["opencode", "opencode-go"])
    assert.deepEqual(data.freeOnly, ["opencode", "opencode-go"])
    assert.equal(data.reserve, "opencode-go")
    assert.equal(data.openrouterTitle, "LaCode score")
    assert.deepEqual(data.aliases, ["cloudflare-ai-gateway", "console-openrouter"])
    assert.deepEqual(data.shared, { opencode: "opencode" })
    assert.deepEqual(data.perModel, ["opencode-go"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("corrupt default manifest falls back to built-in defaults without throwing", () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-manifest-corrupt-"))
  try {
    const scriptsDir = join(dir, "scripts")
    const providersDir = join(dir, "providers")
    mkdirSync(scriptsDir, { recursive: true })
    mkdirSync(providersDir, { recursive: true })
    cpSync(join(repoRoot, "scripts", "provider-manifest.mjs"), join(scriptsDir, "provider-manifest.mjs"))
    writeFileSync(join(providersDir, "manifest.json"), "{broken", "utf8")

    const modUrl = pathToFileURL(join(scriptsDir, "provider-manifest.mjs")).href
    const code = `
      import { RESERVE_PROVIDER, PROVIDER_HEADERS, getProvider } from ${JSON.stringify(modUrl)}
      console.log(JSON.stringify({
        reserve: RESERVE_PROVIDER,
        openrouterReferer: PROVIDER_HEADERS.openrouter?.["HTTP-Referer"] ?? null,
        goReserve: getProvider("opencode-go")?.reserve ?? null,
      }))
    `
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      cwd: dir,
      env: { ...process.env, HOME: dir },
      encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const data = JSON.parse(result.stdout.trim())
    assert.equal(data.reserve, "opencode-go")
    assert.equal(data.openrouterReferer, "https://opencode.ai")
    assert.equal(data.goReserve, true)
    assert.match(result.stderr, /corrupt manifest, using fallback/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("stable flat layout resolves provider-manifest.json next to the script", () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-manifest-stable-"))
  try {
    // Simulate ~/.local/lib/lacode stable install: flat script + flat manifest.
    cpSync(join(repoRoot, "scripts", "provider-manifest.mjs"), join(dir, "provider-manifest.mjs"))
    cpSync(join(repoRoot, "providers", "manifest.json"), join(dir, "provider-manifest.json"))

    const modUrl = pathToFileURL(join(dir, "provider-manifest.mjs")).href
    const code = `
      import { PER_MODEL_PROVIDERS, RESERVE_PROVIDER, getProvider, quotaClassFor } from ${JSON.stringify(modUrl)}
      console.log(JSON.stringify({
        reserve: RESERVE_PROVIDER,
        goFreeOnly: getProvider("opencode-go")?.freeOnly ?? null,
        openrouterTitle: getProvider("openrouter")?.headers?.["X-Title"] ?? null,
        googlePerModel: PER_MODEL_PROVIDERS.has("google"),
        googleQuota: quotaClassFor("google"),
        mistralBucket: getProvider("mistral")?.policy?.sharedBucket ?? null,
        mistralQuota: quotaClassFor("mistral"),
      }))
    `
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      cwd: dir,
      env: { ...process.env, HOME: dir },
      encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const data = JSON.parse(result.stdout.trim())
    assert.equal(data.reserve, "opencode-go")
    assert.equal(data.goFreeOnly, true)
    assert.equal(data.openrouterTitle, "LaCode score")
    assert.equal(data.googlePerModel, true, "the stable copy must load the shipped manifest, not the old fallback")
    assert.equal(data.googleQuota, "normal")
    assert.equal(data.mistralBucket, "mistral")
    assert.equal(data.mistralQuota, "small")
    assert.equal(result.stderr.includes("corrupt manifest"), false, result.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
