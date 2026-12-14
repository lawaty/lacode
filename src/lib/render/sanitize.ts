/**
 * Sanitize text for external consumption (Claude Code, Codex, Copilot, Antigravity, Generic).
 * Removes OpenCode-specific pool ops, @basic/@expert references, and "Free via Zen" markers.
 * The canonical build agent prompt is NOT sanitized (it uses buildAgentSet() directly).
 */
export function sanitizeTextForExternal(text: string): string {
  let result = text

  // Replace @basic with "the default agent"
  result = result.replace(/@basic/gu, "the default agent")

  // Remove "Free via Zen" (and surrounding () if that leaves an empty parenthetical)
  result = result.replace(/\(?\s*Free via Zen\s*\)?/g, "")

  // Replace `` `expert` `` / @expert with "the expert agent" (only these tokens;
  // do not rewrite the word "expertise"). Use a single regex matching both forms.
  result = result.replace(/@expert|`expert`/g, "the expert agent")

  return result
}

/**
 * Remove pool-unavailable section and pool-related lines from a prompt.
 * Called by sanitizePromptForExternal after sanitizeTextForExternal.
 */
function removePoolSection(lines: string[]): string {
  // Remove the "# When the pool is unavailable" section:
  // from that line up to (but not including) the next line starting with "# ",
  // or to EOF if it's the last section.
  const outputLines: string[] = []
  let inPoolSection = false
  for (const line of lines) {
    if (!inPoolSection && line.trim() === '# When the pool is unavailable') {
      inPoolSection = true
      continue // skip the heading line itself
    }
    if (inPoolSection) {
      // If we hit a new top-level heading, stop skipping and keep it
      if (/^# /.test(line)) {
        inPoolSection = false
        outputLines.push(line)
      }
      // Otherwise, skip this line (we're in the pool section)
      continue
    }
    outputLines.push(line)
  }
  return outputLines.join('\n')
}

function removePoolRelatedLines(lines: string[]): string[] {
  // Remove any remaining line that matches:
  // /@expert|`expert`|\b(pooled|pool|slots?|cooldowns?|quota|standby|last-resort|failover|rate limit|ceiling)\b/i
  // Use word boundaries; do not remove ordinary words like "expertise"
  const filteredLines: string[] = []
  for (const line of lines) {
    // Check if the line contains @expert or `expert`
    const hasExpert = /@expert|`expert`/i.test(line)
    // Check for pooled/pool/slots/cooldowns/quota/standby/last-resort/failover/rate limit/ceiling
    // with word boundaries; the \b ensures we don't match "expertise" or "cooldowns" inside other words
    const hasPoolTerms =
      /\b(pooled|pool|slots?|cooldowns?|quota|standby|last-resort|failover|rate limit|ceiling)\b/gi.test(line)
    if (!(hasExpert || hasPoolTerms)) {
      filteredLines.push(line)
    }
  }
  return filteredLines
}

export function sanitizePromptForExternal(prompt: string): string {
  // Step 1: Call sanitizeTextForExternal
  let result = sanitizeTextForExternal(prompt)

  // Step 2: Remove the entire top-level section whose heading is exactly
  // "# When the pool is unavailable" (from that line up to, but not including,
  // the next "^# " line; if it is the last section, to EOF)
  const lines = result.split('\n')
  const afterPoolSection = removePoolSection(lines)
  result = afterPoolSection

  // Step 3: Remove any remaining line that matches the pool-related pattern
  // /@expert|`expert`|\b(pooled|pool|slots?|cooldowns?|quota|standby|last-resort|failover|rate limit|ceiling)\b/i
  const afterPoolLines = removePoolRelatedLines(result.split('\n'))
  result = afterPoolLines.join('\n')

  // Step 4: Collapse 3+ consecutive blank lines to 2
  result = result.replace(/\n{3,}/g, "\n\n")

  // Step 5: Remove any top-level heading left with no body
  // (a heading immediately followed by another "^# " or EOF after trimming blanks)
  let finalLines = result.split('\n')
  const cleanedLines: string[] = []
  for (let i = 0; i < finalLines.length; i++) {
    const line = finalLines[i]
    if (/^# /.test(line)) {
      // Check if this heading has no body: the next non-blank line is another heading
      // or there is no next line (EOF after trimming blanks)
      let hasBody = false
      for (let j = i + 1; j < finalLines.length; j++) {
        const nextLine = finalLines[j]
        if (nextLine.trim() === '') {
          // Skip blank lines, check further
          continue
        }
        if (/^# /.test(nextLine)) {
          // Next non-blank line is a heading - no body for this heading
          break
        }
        // Found actual content - this heading has a body
        hasBody = true
        break
      }
      if (!hasBody) {
        // This heading has no body, skip it
        continue
      }
    }
    cleanedLines.push(line)
  }
  result = cleanedLines.join('\n')

  // Step 6: Return trimmed text with a single trailing newline
  result = result.trimEnd() + "\n"

  return result
}