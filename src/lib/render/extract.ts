export function extractSection(prompt: string, heading: string): string {
  const lines = prompt.split("\n");
  const headingLevel = heading.match(/^#/) ? heading.match(/^#+/)[0].length : 1;

  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i];
    if (trimmed === heading) {
      startIdx = i;
      break;
    }
  }

  if (startIdx === -1) {
    throw new Error(`Heading not found: "${heading}"`);
  }

  // Collect content until next heading of same or higher level
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const headingMatch = line.match(/^#{1,6} /);
    if (headingMatch) {
      const lineLevel = headingMatch[0].length;
      if (lineLevel <= headingLevel) {
        endIdx = i;
        break;
      }
    }
  }

  let content = lines.slice(startIdx + 1, endIdx).join("\n");
  // Also include the heading line itself? No - the spec says "Return that line and everything after it"
  // But we trim trailing whitespace/newlines from the result
  // Actually re-reading: "Return that line and everything after it up to (not including) the next Markdown heading"
  // So we need to include the heading line too
  content = lines.slice(startIdx, endIdx).join("\n");
  // Trim trailing whitespace/newlines
  content = content.replace(/[\n\s]+$/, "");
  return content;
}
