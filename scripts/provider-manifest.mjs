import { existsSync, readFileSync, readdirSync } from "fs"
import { homedir } from "os"
import { dirname, join } from "path"
import { fileURLToPath } from "url"

const here = dirname(fileURLToPath(import.meta.url))

function manifestCandidates() {
  // Repo/package layout: scripts/provider-manifest.mjs -> ../providers/manifest.json
  // Stable layout: ~/.local/lib/lacode/provider-manifest.mjs ->
  // ./provider-manifest.json next to the script (refresh-pool --stable copies
  // the repo manifest there; also accept ./providers/manifest.json and ./manifest.json).
  return [
    join(here, "..", "providers", "manifest.json"),
    join(here, "providers", "manifest.json"),
    join(here, "provider-manifest.json"),
    join(here, "manifest.json"),
  ]
}

function resolveManifestPath() {
  const candidates = manifestCandidates()
  for (let i = 0; i < candidates.length; i++) {
    if (existsSync(candidates[i])) return candidates[i]
  }
  // No shipped manifest found; callers fall back to built-in defaults.
  return candidates[0]
}

const DEFAULT_MANIFEST_PATH = resolveManifestPath()

// Built-in fallback defaults (exact values from today's code). Used when the
// manifest JSON is missing/corrupt so callers keep the same behavior.
const FALLBACK_MANIFEST = Object.freeze({
  version: 1,
  providers: Object.freeze({
    "opencode": Object.freeze({
      probeKind: "session",
      keySource: "auth:opencode",
      freeOnly: true,
      session: true,
      policy: Object.freeze({ sharedBucket: "opencode" }),
    }),
    "opencode-go": Object.freeze({
      probeKind: "session",
      keySource: "auth:opencode-go",
      freeOnly: true,
      session: true,
      reserve: true,
      policy: Object.freeze({ perModel: true }),
    }),
    "openrouter": Object.freeze({
      probeKind: "direct",
      keySource: "auth:openrouter",
      headers: Object.freeze({
        "HTTP-Referer": "https://opencode.ai",
        "X-Title": "LaCode score",
      }),
    }),
    "console-openrouter": Object.freeze({
      probeKind: "direct",
      keySource: "auth:console-openrouter",
      policy: Object.freeze({ memberOnlyAlias: true }),
    }),
    "cloudflare-ai-gateway": Object.freeze({
      probeKind: "direct",
      keySource: "auth:cloudflare-ai-gateway",
      policy: Object.freeze({ memberOnlyAlias: true }),
    }),
  }),
})

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function mergeProvider(base, overlay) {
  var out = Object.assign({}, base, overlay)
  var basePolicy = base && base.policy
  var overlayPolicy = overlay && overlay.policy
  if (isObject(basePolicy) || isObject(overlayPolicy)) {
    out.policy = Object.assign({}, isObject(basePolicy) ? basePolicy : {}, isObject(overlayPolicy) ? overlayPolicy : {})
  }
  var baseHeaders = base && base.headers
  var overlayHeaders = overlay && overlay.headers
  if (isObject(baseHeaders) || isObject(overlayHeaders)) {
    out.headers = Object.assign({}, isObject(baseHeaders) ? baseHeaders : {}, isObject(overlayHeaders) ? overlayHeaders : {})
  }
  return out
}

function mergeManifest(base, overlay) {
  var out = Object.assign({}, base)
  if (overlay && typeof overlay.version === "number") out.version = overlay.version
  var baseProviders = isObject(base && base.providers) ? base.providers : {}
  var overlayProviders = isObject(overlay && overlay.providers) ? overlay.providers : {}
  var providers = Object.assign({}, clone(baseProviders))
  var keys = Object.keys(overlayProviders)
  for (var i = 0; i < keys.length; i++) {
    var id = keys[i]
    var entry = overlayProviders[id]
    if (!isObject(entry)) continue
    providers[id] = mergeProvider(isObject(providers[id]) ? providers[id] : {}, entry)
  }
  out.providers = providers
  return out
}

function validateManifestShape(manifest) {
  if (!isObject(manifest)) return false
  if (!isObject(manifest.providers)) return false
  var providers = manifest.providers
  var keys = Object.keys(providers)
  for (var i = 0; i < keys.length; i++) {
    var id = keys[i]
    var entry = providers[id]
    if (typeof id !== "string" || !id) return false
    if (!isObject(entry)) return false
  }
  return true
}

function readJsonFile(path) {
  var text = readFileSync(path, "utf8")
  var parsed = JSON.parse(text)
  if (!validateManifestShape(parsed)) throw new Error("invalid manifest shape: " + path)
  return parsed
}

function defaultOverlayDir() {
  return join(homedir(), ".config", "lacode", "providers")
}

function loadOverlayFiles(overlayDir) {
  var dir = overlayDir == null ? defaultOverlayDir() : overlayDir
  var names
  try {
    if (!existsSync(dir)) return []
    names = readdirSync(dir).filter(function (name) { return name.endsWith(".json") }).sort()
  } catch (_error) {
    return []
  }
  var overlays = []
  for (var i = 0; i < names.length; i++) {
    var path = join(dir, names[i])
    try {
      overlays.push(readJsonFile(path))
    } catch (_error2) {
      // malformed overlay is skipped (never crash the pipeline)
    }
  }
  return overlays
}

export function loadManifest(overlayDir) {
  var base
  if (existsSync(DEFAULT_MANIFEST_PATH)) {
    // A shipped manifest exists but is unreadable/corrupt: fall back to built-in
    // defaults (do not crash the whole scoring/refresh pipeline).
    try {
      base = readJsonFile(DEFAULT_MANIFEST_PATH)
    } catch (err) {
      console.error(
        "[provider-manifest] corrupt manifest, using fallback:",
        DEFAULT_MANIFEST_PATH,
        err && err.message ? err.message : String(err),
      )
      base = clone(FALLBACK_MANIFEST)
    }
  } else {
    base = clone(FALLBACK_MANIFEST)
  }
  var merged = mergeManifest(clone(FALLBACK_MANIFEST), base)
  var overlays = loadOverlayFiles(overlayDir)
  for (var i = 0; i < overlays.length; i++) {
    merged = mergeManifest(merged, overlays[i])
  }
  return merged
}

var ACTIVE_MANIFEST = loadManifest()

export function getProvider(id, manifest) {
  if (manifest === void 0) manifest = ACTIVE_MANIFEST
  var providers = isObject(manifest && manifest.providers) ? manifest.providers : {}
  var entry = providers[id]
  return isObject(entry) ? entry : null
}

function entries(manifest) {
  if (manifest === void 0) manifest = ACTIVE_MANIFEST
  var providers = isObject(manifest && manifest.providers) ? manifest.providers : {}
  return Object.keys(providers).map(function (id) { return [id, providers[id]] }).filter(function (pair) { return isObject(pair[1]) })
}

function toSet(list) {
  return new Set(list)
}

export const SESSION_PROVIDERS = toSet(
  entries().filter(function (pair) {
    var id = pair[0]
    var entry = pair[1]
    return entry.session === true || entry.probeKind === "session" || id === "opencode" || id === "opencode-go"
  }).map(function (pair) { return pair[0] }),
)

export const FREE_ONLY_PROVIDERS = toSet(
  entries().filter(function (pair) { return pair[1].freeOnly === true }).map(function (pair) { return pair[0] }),
)

export const RESERVE_PROVIDER = (function () {
  var hit = entries().find(function (pair) { return pair[1].reserve === true })
  return hit ? hit[0] : "opencode-go"
})()

export const MEMBER_ONLY_ALIAS_PROVIDERS = toSet(
  entries().filter(function (pair) { return pair[1] && pair[1].policy && pair[1].policy.memberOnlyAlias === true }).map(function (pair) { return pair[0] }),
)

export const SHARED_PROVIDER_BUCKETS = entries().reduce(function (out, pair) {
  var id = pair[0]
  var entry = pair[1]
  if (entry && entry.policy && typeof entry.policy.sharedBucket === "string") out[id] = entry.policy.sharedBucket
  return out
}, {})

export const PER_MODEL_PROVIDERS = toSet(
  entries().filter(function (pair) { return pair[1] && pair[1].policy && pair[1].policy.perModel === true }).map(function (pair) { return pair[0] }),
)

export const PROVIDER_HEADERS = entries().reduce(function (out, pair) {
  var id = pair[0]
  var entry = pair[1]
  if (isObject(entry && entry.headers) && Object.keys(entry.headers).length > 0) out[id] = Object.assign({}, entry.headers)
  return out
}, {})

export function quotaClassFor(providerId, manifest) {
  if (manifest === void 0) manifest = ACTIVE_MANIFEST
  var entry = getProvider(providerId, manifest)
  var policy = entry && entry.policy
  if (policy && policy.quotaClass === "normal") return "normal"
  return "small"
}

export function statusAliasesFor(id, manifest) {
  if (manifest === void 0) manifest = ACTIVE_MANIFEST
  var entry = getProvider(id, manifest)
  var aliases = entry && entry.statusAliases
  return isObject(aliases) ? Object.assign({}, aliases) : null
}

export const PROVIDER_MANIFEST = ACTIVE_MANIFEST
