/**
 * Strips hallucinated `<SYSTEM_MESSAGE>` turn-boundary bleeds emitted by long-running models
 * (e.g. Gemini continuing past EOS with `user\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[Message] ... </SYSTEM_MESSAGE>`).
 *
 * Strictly ignores fenced code blocks (` ``` ` / ` ~~~ `) and ordinary inline mentions of `<SYSTEM_MESSAGE>`
 * so technical explanations or documentation are never corrupted.
 */

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const ROLE_LINE_RE = /^[ \t]*(?:user|model)[ \t]*$/;
const PREAMBLE_LINE_RE = /^[ \t]*(?:(?:user|model)[ \t]+)?The following is a <SYSTEM_MESSAGE> not actually sent by the user\./;
const DIRECT_OPEN_INLINE_RE = /^[ \t]*<SYSTEM_MESSAGE>[ \t]*\[Message\b/;
const DIRECT_OPEN_BARE_RE = /^[ \t]*<SYSTEM_MESSAGE>[ \t]*$/;
const MESSAGE_HEADER_RE = /^[ \t]*\[Message\b/;
const CLOSE_TAG = "</SYSTEM_MESSAGE>";

export function stripHallucinatedSystemMessages(raw: string): string {
  if (!raw || !raw.includes("<SYSTEM_MESSAGE>")) return raw;

  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];

  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    if (fenceChar) {
      out.push(line);
      const closeRe =
        fenceChar === "`"
          ? new RegExp(`^[ \\t]{0,3}\`{${fenceLen},}[ \\t]*$`)
          : new RegExp(`^[ \\t]{0,3}~{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      i++;
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      fenceChar = marker[0] as "`" | "~";
      fenceLen = marker.length;
      out.push(line);
      i++;
      continue;
    }

    // Detect start of a leaked `<SYSTEM_MESSAGE>` block at line start
    let leakStart = -1;
    let sawOpenTag = false;

    if (ROLE_LINE_RE.test(line)) {
      const next = lines[i + 1] ?? "";
      const next2 = lines[i + 2] ?? "";
      if (PREAMBLE_LINE_RE.test(next)) {
        leakStart = i;
        i += 2;
      } else if (DIRECT_OPEN_INLINE_RE.test(next)) {
        leakStart = i;
        sawOpenTag = true;
        i += 2;
      } else if (DIRECT_OPEN_BARE_RE.test(next) && MESSAGE_HEADER_RE.test(next2)) {
        leakStart = i;
        sawOpenTag = true;
        i += 3;
      }
    } else if (PREAMBLE_LINE_RE.test(line)) {
      leakStart = i;
      i += 1;
    } else if (DIRECT_OPEN_INLINE_RE.test(line)) {
      leakStart = i;
      sawOpenTag = true;
      i += 1;
    } else if (DIRECT_OPEN_BARE_RE.test(line) && MESSAGE_HEADER_RE.test(lines[i + 1] ?? "")) {
      leakStart = i;
      sawOpenTag = true;
      i += 2;
    }

    if (leakStart < 0) {
      out.push(line);
      i++;
      continue;
    }

    // Consume until `</SYSTEM_MESSAGE>` (or EOF while streaming).
    // If only the preamble appeared without an open `<SYSTEM_MESSAGE>` line within 3 lines, stop cleanly so real prose is never swallowed.
    let linesSincePreamble = 0;
    let closed = false;
    while (i < lines.length) {
      const cur = lines[i]!;
      const closeIdx = cur.indexOf(CLOSE_TAG);
      if (closeIdx >= 0) {
        const trailing = cur.slice(closeIdx + CLOSE_TAG.length).trim();
        if (trailing) out.push(trailing);
        i++;
        closed = true;
        break;
      }
      if (!sawOpenTag) {
        if (DIRECT_OPEN_INLINE_RE.test(cur) || DIRECT_OPEN_BARE_RE.test(cur)) {
          sawOpenTag = true;
        } else {
          linesSincePreamble++;
          // Allow the second sentence of the standard preamble plus blank separator line before `<SYSTEM_MESSAGE>`
          if (linesSincePreamble > 4 && cur.trim() !== "") {
            // Unfollowed preamble (not a real block): stop consuming before this line
            break;
          }
        }
      }
      i++;
    }

    // Trim excessive blank lines left immediately before the excised block
    while (out.length > 0 && out[out.length - 1]!.trim() === "" && (i >= lines.length || !closed)) {
      out.pop();
    }
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
