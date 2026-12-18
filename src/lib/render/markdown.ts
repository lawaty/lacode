export function marker(targetId: string): string {
  return `<!-- lacode:render target=${targetId} schema=v1 -->`;
}

export function demoteHeadings(body: string, levels: number): string {
  return body.replace(/^(#{1,6}) /gm, (_match, hashes: string) => {
    const newLevel = Math.min(hashes.length + levels, 6);
    return "#".repeat(newLevel) + " ";
  });
}

export function withFrontmatter(fm: Record<string, string>, body: string): string {
  const entries: string[] = [];
  for (const [key, value] of Object.entries(fm)) {
    const quotedValue = JSON.stringify(String(value));
    entries.push(`${key}: ${quotedValue}`);
  }
  // Format: ---\nkey: "value"\n...\n---\n\nbody
  return `---${"\n"}${entries.join("\n")}\n---\n\n${body}`;
}

import { sanitizeTextForExternal, sanitizePromptForExternal } from "./sanitize.ts"
import type { InstructionModel, MapMaintenance, RoleDef, PortableCommand } from "./types.ts"

export function composeRoleDoc(role: RoleDef, targetId: string): string {
  const fm: Record<string, string> = {
    name: `lacode-${role.id}`,
    description: sanitizeTextForExternal(role.description),
  };
  const frontmatter = withFrontmatter(fm, "");
  // Format: frontmatter + marker + blank line + prompt (with one trailing newline at EOF)
  return `${frontmatter}<!-- lacode:render target=${targetId} schema=v1 -->\n\n${sanitizePromptForExternal(role.prompt)}\n`;
}

export function composeCommandDoc(cmd: PortableCommand, targetId: string): string {
  const fm: Record<string, string> = {
    description: cmd.description,
  };
  const frontmatter = withFrontmatter(fm, "");
  const preamble = `Run this with the \`lacode-context\` subagent; its system prompt contains the procedures referenced below.`;
  return `${frontmatter}<!-- lacode:render target=${targetId} schema=v1 -->\n\n${preamble}\n\n${cmd.template}\n`;
}

export function composeInstructionsDoc(model: InstructionModel, targetId: string, mapMaintenance: MapMaintenance = "auto"): string {
  // Marker is the FIRST line, before the H1, since there is no frontmatter
  const markerLine = `<!-- lacode:render target=${targetId} schema=v1 -->`;
  const targetHeader = `# LaCode instructions for ${targetId}`;

  const maintenanceBody = mapMaintenance === "delegate"
    ? model.mapMaintenanceDelegate
    : mapMaintenance === "inline"
      ? model.mapMaintenanceInline
      : model.mapMaintenanceAuto;

  // Emit prose sections in order: intro, map-check, map-maintenance, critique
  const sections: { id: string; title: string; body: string }[] = [
    { id: "intro", title: "Intro", body: model.sections.find(s => s.id === "intro")?.body ?? "" },
    { id: "map-check", title: "Map Check", body: model.sections.find(s => s.id === "map-check")?.body ?? "" },
    { id: "map-maintenance", title: "Map maintenance", body: maintenanceBody },
    { id: "critique", title: "Critique", body: model.sections.find(s => s.id === "critique")?.body ?? "" },
  ];

  let output = `${markerLine}\n${targetHeader}\n\n`;

  for (const section of sections) {
    output += `## ${section.title}\n\n${demoteHeadings(section.body, 2)}\n\n`;
  }

  // Roles
  output += `## Roles\n`;
  for (const role of model.roles) {
    output += `### Role: ${role.id}\n\n${sanitizeTextForExternal(role.description)}\n\n${demoteHeadings(sanitizePromptForExternal(role.prompt), 3)}\n\n`;
  }

  // Commands
  output += `## Commands\n`;
  for (const cmd of model.commands) {
    output += `### Command: ${cmd.name}\n\n${cmd.description}\n\n\`\`\`text\n${cmd.template}\n\`\`\`\n\n`;
  }

  // OpenCode-only features (not rendered)
  output += `## OpenCode-only features (not rendered)\n`;
  for (const np of model.notPortable) {
    output += `- **${np.name}** — ${np.reason}\n`;
  }

  // Adapter note
  const adapterNote = model.sections.find(s => s.id === "adapter-note");
  output += `## Adapter Note\n\n${demoteHeadings(adapterNote?.body ?? "", 2)}\n`;

  // Ensure exactly one trailing newline
  if (!output.endsWith("\n")) {
    output += "\n";
  }
  // Remove any extra trailing newlines beyond one
  while (output.endsWith("\n\n")) {
    output = output.slice(0, -1);
  }

  return output;
}