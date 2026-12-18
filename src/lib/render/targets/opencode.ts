import { marker } from "../markdown.ts";
import { buildAgentSet } from "../../../agents.ts";
import { COMMANDS } from "../../../commands.ts";

export const openCode: RenderTarget = {
  id: "opencode",
  displayName: "OpenCode (native; export only)",
  status: "supported",
  docsUrl: "",
  detection: { files: ["opencode.json", "opencode.jsonc"] },
  capabilities: {
    imports: true,
    subagents: true,
    commands: true,
    frontmatter: "none",
  },
  artifacts: [
    {
      path: ".lacode/render/opencode/injected.json",
      kind: "export",
      policy: "marker-gated",
    },
  ],
  mapMaintenance: "auto",
  compose(model) {
    return [
      {
        path: ".lacode/render/opencode/injected.json",
        content: JSON.stringify(
          {
            "_lacodeRender": marker("opencode"),
            agent: buildAgentSet(),
            command: COMMANDS,
          },
          null,
          2,
        ) + "\n",
      },
    ];
  },
  setup: [
    "OpenCode loads these natively via the plugin, so this export is for transparency/auditing only; nothing needs to be imported from the generated file.",
  ],
};
