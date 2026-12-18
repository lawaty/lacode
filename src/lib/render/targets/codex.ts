import { composeInstructionsDoc } from "../markdown.ts"

export const codex: RenderTarget = {
  id: "codex",
  displayName: "OpenAI Codex",
  status: "supported",
  docsUrl: "",
  detection: { files: ["AGENTS.md"] },
  capabilities: {
    imports: false,
    subagents: false,
    commands: false,
    frontmatter: "none",
  },
  artifacts: [
    {
      path: ".lacode/render/codex/AGENTS-lacode.md",
      kind: "instructions",
      policy: "marker-gated",
    },
    {
      path: "AGENTS.md",
      kind: "pointer",
      policy: "append-pointer",
      pointerLine:
        "Before each task, read and follow .lacode/render/codex/AGENTS-lacode.md (LaCode instructions for Codex).",
    },
  ],
  mapMaintenance: "inline",
  compose(model) {
    return [
      {
        path: ".lacode/render/codex/AGENTS-lacode.md",
        content: composeInstructionsDoc(model, "codex", "inline"),
      },
    ]
  },
  setup: [
    "codex reads `AGENTS.md` natively and has no `@import`, so the pointer line is followed by the model, not guaranteed by the engine; run `lacode render --target codex` and commit both files",
    "roles/commands degrade to sections (no subagents/repo prompts)",
  ],
}
