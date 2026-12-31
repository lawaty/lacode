# Pool presets

A preset is the pool's slot list: which models your pooled subagents share, and
how many concurrent sessions each one gets. It is one JSON file.

> **Note:** The bundled preset is an opencode/opencode-go example, not a
> requirement. Put any `provider/model-id` slots in `pool.txt` or `pool.json`.
> The Go head/tail layout is the maintained default only while opencode-go is
> available; otherwise the refresh/selection tooling builds and validates a
> provider-neutral, score-ranked pool.

## Resolution chain

LaCode reads the first source that yields usable slots, in this order:

| # | Source | Where |
|---|--------|-------|
| 1 | plugin options | `["@lawaty/lacode", { "models": { "slots": [...] } }]` |
| 2 | user config | `~/.config/lacode/pool.txt` (flat, preferred) or `~/.config/lacode/pool.json` (JSON) |
| 3 | bundled preset | `presets/free-tier.json` |
| 4 | built-in default | hardcoded in `src/lib/pool.ts`, so routing always works |

The same logic lives in `resolveModels()` in `src/lib/pool.ts`, and it is the
single place it is implemented.

Missing, unreadable, or structurally broken falls **through to the next link**
and logs one warning. Nothing here ever throws into opencode — a pool that cannot
route takes every parallel spawn in the process down with it. Source 2's parent
directory (`~/.config/lacode/`) is created at plugin startup so you can drop a
file in without `mkdir` first.

Sources 1 and 2 win outright: if they parse, the bundled preset is never read.
Source 3 is a default, not a floor.

The pool files are not frozen at startup: the running process watches them,
reloads the slot table, re-binds the variant agents and validates every slot, so a
change here takes effect without a restart. Plugin CODE still needs one.

## The flat pool file (recommended)

`~/.config/lacode/pool.txt` is one model per line — edit a model id, a weight or
a ceiling in place, no JSON and no objects:

```text
# provider/model-id                       weight  ceil:<max-parallel>  c:<context>
opencode/big-pickle                       3       ceil:6                c:200000
opencode-go/beam-free       2       c:200000
opencode/deepseek-v4.1-flash-free         1       c:200000
opencode/glm-5.3-flash-free               1       c:200000
```

`#` starts a comment (whole-line or trailing), blank lines are ignored, and the
weight is optional (default 1). `ceil:<max-parallel>` is optional and is the
slot's hard concurrency cap (max parallel sessions); it must be at least the
weight, and absent means the ceiling is the weight. `c:<context>` is the model's context window in tokens; the router skips slots too small for the prompt and otherwise keeps declaration order, and it is optional for hand-written lines. The rules are exactly the same as the JSON form
below: any number of slots, a model may repeat on another line, split on the
first slash only. The loader accepts either shape in the same file, so a leading
`{` means JSON and anything else means the flat form.

The list is **one ordered table**, not a separate fallback tier: a later slot is
the implicit fallback for the ones before it and is used only when every earlier
usable slot is at its weight. A legacy `# --- fallback ---` (or `[fallback]`)
marker, or a `"fallbackSlots": [...]` array in JSON, is still accepted: the
marker is ignored and its entries are folded onto the tail of the same ordered
list, with a deprecation warning.

The refresh selector builds `opencode-go` head first (up to 3 slots at
w4/w3/w3), then a provider-diverse middle, then `opencode` tail (up to 2 at w3
with `b:opencode`). A **shared provider** (Mistral, Cloudflare, openrouter,
unknown) is capped at **one slot at w1/w2** because its free models spend one
quota window; **per-model providers** (Google, Groq) may use two middle slots at
w2/w1. Shared/unknown providers carry `b:<provider>` so a limit on one benches
them all. `opencode-go` and `opencode` are exempt from the diversity trim. The paid
last resort is a **cash budget** in cents per slot per rolling hour
(`paidReserve`; default 0 = opt-in, `true` = 5¢/slot, `0` = off). The refresh
keeps the two cheapest paid opencode-go models as weight-2 `lastresort` slots
after the standbys; they are auto-allowed and used only when no free slot is
routable, and each spawn is charged from its token usage.

## Schema

```jsonc
{
  "slots": [
    { "model": "provider/model-id", "weight": 3, "ceiling": 6 },
    { "model": "provider/another-id" }        // weight defaults to 1, ceiling to the weight
  ]
}
```

| Field | Required | Meaning |
|-------|----------|---------|
| `model` | yes | `provider/model-id`, split on the **first** slash only |
| `weight` | no | per-pass concurrency budget; absent = 1 |
| `ceiling` | no | hard concurrency cap (max parallel sessions); must be >= `weight`. Absent = the weight |

`$comment` is a JSON-legal array of strings and is ignored by the loader; the
bundled preset uses it to explain itself in place.

## Validation — structure only

The loader checks shape and nothing else:

- `slots` must be a non-empty array
- each `model` must contain a `/`
- a model may appear on more than one line; each line is its own slot with its
  own load counter and weight
- `weight` must be a number in `(0, 100]`; a bad one **warns and uses 1** rather
  than dropping the slot, because losing a model to a typo in a count costs real
  capacity
- there is no slot cap: one hidden variant agent is declared per base per
  resolved slot, and the watcher declares a variant if a reload grows the table
- `tier` is accepted as an alias for `weight` (`primary` → 2,
  `overflow` → 1) and warns

**Cost is never validated.** Any provider/model-id string is accepted, including
paid and proprietary models. There is no free-tier allowlist anywhere in the
package — a preset of frontier models is exactly as valid as the bundled one. The
bundled preset is built from 0/0-cost models because that is a good default, not
because the pool requires it.

## Weight, precisely

A weight is a slot's per-pass budget: the number of concurrent claims one pass
may add to it before the next slot is preferred. Its hard cap is the `ceiling`
(max parallel sessions), which defaults to the weight and can be raised per slot
with a `ceiling` field (flat form `ceil:<n>`). The pool's capacity is the **sum
of the ceilings**, so a weight-3 slot with ceiling 6 may hold 6 concurrent
sessions, and listing a model on two lines gives it two independent budgets.

Routing repeats the pass:

1. fill each usable slot up to its weight, in declaration order
2. once every usable slot has reached its weight, the next pass deepens each
   usable slot toward its ceiling

A slot is skipped when it is cooling, unavailable, or at its ceiling. When every
usable slot is at its ceiling, the pool is at capacity and overflow goes to the
least loaded usable slot; the pool never refuses work. With no ceiling set the
slot stops at its weight, so the historical one-pass behaviour is unchanged.

Live claims decide the next slot: a released claim immediately reopens its
slot, and there is no stored position.

Equal weights give a plain pass in list order. List order is preference, so
put the slots you want preferred first at the top of the list.

Spreading at least two providers across the slots is worth doing deliberately: a
provider-wide rate limit takes out every slot on that provider at once.

## Writing your own

Write `~/.config/lacode/pool.txt` (the flat form above) — that is the whole job.
Or put the same slots in a JSON `~/.config/lacode/pool.json`, or pass `models`
inline from `opencode.jsonc` when you want the list version-controlled beside
the rest of your config:

```jsonc
{
  "plugin": [
    ["@lawaty/lacode", {
      "models": {
        "slots": [
          { "model": "anthropic/claude-sonnet-4-5", "weight": 2 },
          { "model": "opencode/big-pickle", "weight": 1 }
        ]
      }
    }]
  ]
}
```

Whichever provider a slot names must be configured in your own opencode config,
or the model cannot resolve. The pool appends the model id to that provider's
`whitelist` if it has one — the whitelist is an allowlist, so opencode deletes
the model from the provider without it and the agent silently resolves to
nothing — but it cannot invent a provider, and it never writes a whitelist you
did not already have: an absent one already allows every model the provider
offers.

Check what it did in the opencode log: the pool logs the resolved source,
each bound slot with its model and weight, and each routed spawn. Pool inspection
tools are not exposed to agents.