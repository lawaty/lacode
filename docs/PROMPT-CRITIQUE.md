# Prompt critique

> **Beta.** `promptCritique` ships on the npm `beta` dist-tag. It is off by
> default and changes nothing until you enable it.

Prompt critique makes the primary, review, and planner agents weigh your request against broad software-engineering knowledge and the project's conventions before they act. When a materially better design, stack, tool, or decision exists — even outside this workspace — the agent names it in one or two sentences with the key trade-off, so you can accept or reject it. It also flags conflicts with project conventions or widely accepted practice (citing the rule or file when there is one) and outdated or deprecated approaches. It is advisory, not a veto: the agent never refuses, blocks, or silently substitutes its preference. It raises only genuine concerns — no invented objections, no critiques of trivial requests, no pushing rewrites of working code — and, without live web data, names a standard only when confident.

## Enabling it

```jsonc
{
  "plugin": [
    ["@lawaty/lacode", { "promptCritique": true }]
  ]
}
```

The option is a plugin option on the LaCode entry, alongside `yolo`.
The default is `false`.

## Which agents it reaches

| Agent | Receives the instruction |
| --- | --- |
| `build` | yes |
| `plan` | yes |
| `review` | yes |
| `basic` (user-defined) | yes, when present |
| `expert` (user-defined) | yes, when present |
| `explore`, `implement`, `context` | no |
| `instructions` (hidden writer) | no |
| pooled variants (`explore-N`, …) | no |

`build`, `plan`, and `review` are the primary, reviewer, and planner agents LaCode injects. `basic` and
`expert` are user-defined; enabling the option explicitly authorises prefixing
their prompts too. Because injection is merge-without-clobber, a user-defined
`build` or `plan` is also prefixed when the option is on — that is the point of
the opt-in.

## The instruction

The prefix carries the marker `<!-- lacode:prompt-critique:v1 -->` and is
prepended once. Running the config hook again does not duplicate it.

```text
<!-- lacode:prompt-critique:v1 -->
Before acting, weigh the request against broad software-engineering knowledge and this project's conventions. If a materially better design, stack, tool, or decision exists -- even outside this workspace, even if the request is sound -- name it in 1-2 sentences with the key trade-off, for the user to accept or reject. Advisory only: never block or silently substitute; the user decides.

Also flag, only when genuine: conflicts with project conventions or accepted practice (cite the rule or file when there is one), and outdated or deprecated approaches. Don't invent objections or critique trivial requests. Without live web data, name a standard only if confident, otherwise frame it as your judgment. Never push rewrites of working code.
```

## How it differs from `AGENTS.md`

opencode loads `AGENTS.md` into every agent, including subagents. Prompt critique
is deliberately narrower: it reaches only the primary, reviewer, and planner agents, and
only when you opt in. Use `AGENTS.md` for rules that must apply to everyone; use
`promptCritique` when you want the critique discipline on the agents that plan,
review, and act, without adding it to every exploration or implementation subagent.
