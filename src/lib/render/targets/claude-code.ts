import { marker, demoteHeadings } from "../markdown.ts";
import { composeRoleDoc, composeCommandDoc } from "../markdown.ts";
import type {
  RenderTarget,
  InstructionModel,
  RoleDef,
  PortableCommand,
  Section,
  SectionId,
} from "../types";

export const claudeCode: RenderTarget = {
  id: "claude-code",
  displayName: "Claude Code",
  status: "supported",
  docsUrl: "",
  detection: { files: ["CLAUDE.md", ".claude"] },
  capabilities: { imports: true, subagents: true, commands: true, frontmatter: "yaml" },
  artifacts: [
    { path: ".lacode/render/claude/instructions.md", kind: "instructions", policy: "marker-gated" },
    { path: "CLAUDE.md", kind: "pointer", policy: "append-pointer", pointerLine: "@.lacode/render/claude/instructions.md" },
    { path: ".claude/agents/lacode-{role.id}.md", kind: "role", policy: "marker-gated" },
    { path: ".claude/commands/lacode/{command}.md", kind: "command", policy: "marker-gated" },
  ],
  compose(model: InstructionModel): RenderFile[] {
    // -- instructions bundle content --
    const markerLine = marker("claude-code");
    const targetHeader = "# LaCode instructions for Claude Code";

    // Emit prose sections in order: intro, map-check, one-writer, critique
    const sections: { id: string; title: string; body: string }[] = [
      {
        id: "intro",
        title: "Intro",
        body: model.sections.find((s) => s.id === "intro")?.body ?? "",
      },
      {
        id: "map-check",
        title: "Map Check",
        body: model.sections.find((s) => s.id === "map-check")?.body ?? "",
      },
      {
        id: "one-writer",
        title: "One Writer",
        body: model.sections.find((s) => s.id === "one-writer")?.body ?? "",
      },
      {
        id: "critique",
        title: "Critique",
        body: model.sections.find((s) => s.id === "critique")?.body ?? "",
      },
    ];

    let output =
      `${markerLine}\n${targetHeader}\n\n`;

    for (const section of sections) {
      output += `## ${section.title}\n\n${demoteHeadings(section.body, 2)}\n\n`;
    }

    // Roles section
    output += `## Roles\n`;
    output += `These are available as Claude Code subagents in .claude/agents/:\n`;
    for (const role of model.roles) {
      output += `- lacode-${role.id} — ${role.description}\n`;
    }

    // Commands section
    output += `## Commands\n`;
    output += `They are in .claude/commands/lacode/:\n`;
    for (const cmd of model.commands) {
      output += `- ${cmd.name} — ${cmd.description}\n`;
    }

    // OpenCode-only features (not rendered)
    output += `## OpenCode-only features (not rendered)\n`;
    for (const np of model.notPortable) {
      output += `- **${np.name}** — ${np.reason}\n`;
    }

    // Adapter note
    const adapterNote = model.sections.find((s) => s.id === "adapter-note");
    output += `## Adapter Note\n\n${demoteHeadings(adapterNote?.body ?? "", 2)}\n`;

    // Exactly one trailing newline
    if (!output.endsWith("\n")) {
      output += "\n";
    }
    while (output.endsWith("\n\n")) {
      output = output.slice(0, -1);
    }

    const instructionsFile: RenderFile = {
      path: ".lacode/render/claude/instructions.md",
      content: output,
    };

    // Role files: one per role
    const roleFiles = model.roles.map((role) => ({
      path: `.claude/agents/lacode-${role.id}.md`,
      content: composeRoleDoc(role, "claude-code"),
    }));

    // Command files: one per command
    const commandFiles = model.commands.map((cmd) => ({
      path: `.claude/commands/lacode/${cmd.name}.md`,
      content: composeCommandDoc(cmd, "claude-code"),
    }));

    return [instructionsFile, ...roleFiles, ...commandFiles];
  },
  setup: [
    "commit the generated files",
    "CLAUDE.md now contains one @-import pointer line — leave the rest untouched",
    "hooks/MCP are out of scope for this render",
  ],
};