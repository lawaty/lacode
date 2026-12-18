import { composeInstructionsDoc } from "../markdown.ts"
import { marker } from "../markdown.ts"

export const generic: RenderTarget = {
  id: "generic",
  displayName: "Generic markdown (AGENTS.md)",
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
      path: ".lacode/render/generic/instructions.md",
      kind: "instructions",
      policy: "marker-gated",
    },
    {
      path: "AGENTS.md",
      kind: "pointer",
      policy: "append-pointer",
      pointerLine:
        "Before each task, read and follow .lacode/render/generic/instructions.md (LaCode instructions for this agent).",
    },
  ],
  mapMaintenance: "inline",
  compose(model) {
    return [
      {
        path: ".lacode/render/generic/instructions.md",
        content: composeInstructionsDoc(model, "generic", "inline"),
      },
    ]
  },
  setup: [
    "Run `lacode render --target generic` from the repo root",
    "Commit the generated file and the single `AGENTS.md` pointer line",
  ],
}
