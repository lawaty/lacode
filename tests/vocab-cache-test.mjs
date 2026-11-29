import assert from "node:assert/strict"
import { test } from "node:test"
import {
  cacheKey,
  cachePath,
  loadWorkspaceVocabulary,
} from "../src/lib/vocab-cache.ts"

const NOW = 1_000_000
const TTL = 600_000

const localEntry = {
  transport: "local",
  root: "/proj/myapp",
  vocab: "/proj/myapp/.opencode/context/vocab.md",
  title: "myapp",
  source: "open",
}

const remoteEntry = {
  transport: "ssh",
  host: "devbox",
  root: "/home/dev/myapp",
  vocab: "/home/dev/myapp/.opencode/context/vocab.md",
  title: "myapp",
  source: "open",
}

// A deps bundle with injected effects: no disk, no clock, no ssh.
function makeDeps(overrides = {}) {
  return {
    readFile: async () => null,
    writeFile: async () => {},
    mkdir: async () => {},
    stat: async () => null,
    spawnRefresh: () => {},
    now: () => NOW,
    cacheRoot: "/cache",
    ttlMs: TTL,
    ...overrides,
  }
}

// Serve file contents by basename, like the project-vocabulary tests do.
const reader = (files) => async (path) => {
  const name = path.split(/[\\/]/).pop()
  return Object.prototype.hasOwnProperty.call(files, name) ? files[name] : null
}

test("local workspace with vocab.md returns local terms", async () => {
  const deps = makeDeps({
    readFile: reader({ "vocab.md": "- react\n- vite\n" }),
  })
  const result = await loadWorkspaceVocabulary(localEntry, deps)
  assert.equal(result.source, "local")
  assert.deepEqual(result.terms, ["react", "vite", "myapp"])
})

test("local workspace without vocab.md falls back to manifests", async () => {
  const deps = makeDeps({
    readFile: reader({
      "package.json": JSON.stringify({
        name: "myapp",
        dependencies: { react: "^18", vite: "^5" },
      }),
    }),
  })
  const result = await loadWorkspaceVocabulary(localEntry, deps)
  assert.equal(result.source, "local")
  assert.deepEqual(result.terms, ["myapp", "react", "vite"])
})

test("remote fresh cache is served without a refresh", async () => {
  let refreshes = 0
  const deps = makeDeps({
    stat: async () => ({ mtimeMs: NOW - 1000 }),
    readFile: async () => "- cachedterm\n- another\n",
    spawnRefresh: () => { refreshes += 1 },
  })
  const result = await loadWorkspaceVocabulary(remoteEntry, deps)
  assert.equal(result.source, "remote-cache")
  assert.deepEqual(result.terms, ["cachedterm", "another"])
  assert.equal(refreshes, 0)
})

test("remote stale cache triggers one refresh and still serves stale terms", async () => {
  const calls = []
  const deps = makeDeps({
    stat: async () => ({ mtimeMs: NOW - TTL - 1 }),
    readFile: async () => "- stale\n",
    spawnRefresh: (host, vocab) => { calls.push([host, vocab]) },
  })
  const result = await loadWorkspaceVocabulary(remoteEntry, deps)
  assert.equal(result.source, "remote-cache")
  assert.deepEqual(result.terms, ["stale"])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], [remoteEntry.host, remoteEntry.vocab])
})

test("remote missing cache triggers one refresh and returns none", async () => {
  let refreshes = 0
  const deps = makeDeps({
    stat: async () => null,
    readFile: async () => null,
    spawnRefresh: () => { refreshes += 1 },
  })
  const result = await loadWorkspaceVocabulary(remoteEntry, deps)
  assert.deepEqual(result, { terms: [], source: "none" })
  assert.equal(refreshes, 1)
})

test("corrupt cache returns none but still refreshes", async () => {
  let refreshes = 0
  const deps = makeDeps({
    stat: async () => ({ mtimeMs: NOW - 10 }),
    readFile: async () => "this is not a vocab file\nno bullets here\n",
    spawnRefresh: () => { refreshes += 1 },
  })
  const result = await loadWorkspaceVocabulary(remoteEntry, deps)
  assert.deepEqual(result, { terms: [], source: "none" })
  assert.equal(refreshes, 1)
})

test("TTL boundary: exactly ttl is stale, just inside is fresh", async () => {
  const atBoundary = makeDeps({
    stat: async () => ({ mtimeMs: NOW - TTL }),
    readFile: async () => "- term\n",
    spawnRefresh: () => {},
  })
  let boundaryRefreshes = 0
  atBoundary.spawnRefresh = () => { boundaryRefreshes += 1 }
  const boundary = await loadWorkspaceVocabulary(remoteEntry, atBoundary)
  assert.equal(boundary.source, "remote-cache")
  assert.equal(boundaryRefreshes, 1, "at exactly ttl the cache is stale")

  let insideRefreshes = 0
  const inside = makeDeps({
    stat: async () => ({ mtimeMs: NOW - TTL + 1 }),
    readFile: async () => "- term\n",
    spawnRefresh: () => { insideRefreshes += 1 },
  })
  const fresh = await loadWorkspaceVocabulary(remoteEntry, inside)
  assert.equal(fresh.source, "remote-cache")
  assert.equal(insideRefreshes, 0, "just inside ttl the cache is fresh")
})

test("cache key is stable, hex, and path is rooted under it", () => {
  const key = cacheKey(remoteEntry)
  assert.equal(key, cacheKey(remoteEntry))
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.notEqual(key, cacheKey({ ...remoteEntry, vocab: "/other/vocab.md" }))
  assert.equal(cachePath("/cache", remoteEntry), `/cache/${key}/vocab.md`)
})

test("invalid host does not spawn a refresh", async () => {
  for (const host of ["-evil", "bad/host", "has space", ""]) {
    let refreshes = 0
    const deps = makeDeps({
      stat: async () => null,
      spawnRefresh: () => { refreshes += 1 },
    })
    const result = await loadWorkspaceVocabulary({ ...remoteEntry, host }, deps)
    assert.deepEqual(result, { terms: [], source: "none" })
    assert.equal(refreshes, 0, `host ${JSON.stringify(host)} must not spawn`)
  }
})

test("a refresh failure never throws", async () => {
  const throwing = makeDeps({
    stat: async () => ({ mtimeMs: NOW - TTL - 1 }),
    readFile: async () => "- stale\n",
    spawnRefresh: () => { throw new Error("ssh exploded") },
  })
  const result = await loadWorkspaceVocabulary(remoteEntry, throwing)
  assert.equal(result.source, "remote-cache")
  assert.deepEqual(result.terms, ["stale"])

  const rejecting = makeDeps({
    stat: async () => null,
    spawnRefresh: () => Promise.reject(new Error("async ssh exploded")),
  })
  const empty = await loadWorkspaceVocabulary(remoteEntry, rejecting)
  assert.deepEqual(empty, { terms: [], source: "none" })
})
