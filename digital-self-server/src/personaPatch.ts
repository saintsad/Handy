export interface PersonaItem {
  id: number;
  text: string;
}

export interface PersonaSection {
  heading: string;
  items: PersonaItem[];
}

export interface PersonaDocument {
  preamble: string;
  sections: PersonaSection[];
}

export type PersonaPatchOp =
  | { op: "add"; section: string; text: string }
  | { op: "replace"; id: number; text: string }
  | { op: "remove"; id: number };

export interface ApplyPersonaPatchResult {
  markdown: string;
  appliedOps: number;
  usedFullRewriteFallback: boolean;
  parsedJson: boolean;
}

const PLACEHOLDER_RE = /^-\s*\(not yet synthesized\)$/i;
const OFFLINE_NOTES_HEADING = "recent captured notes (offline sync)";

function normalizeHeadingKey(raw: string): string {
  return raw
    .replace(/^#+\s*/, "")
    .trim()
    .toLowerCase();
}

function normalizeBulletText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^(?:[-*]|\d+\.|#{1,6})\s/.test(trimmed)) {
    return trimmed;
  }
  return `- ${trimmed}`;
}

function isTopLevelLine(line: string): boolean {
  return /^(?:[-*]|\d+\.|#{3,6})\s/.test(line);
}

/** Parse `persona.md` into preamble + `##` sections with indexed bullet items. */
export function parsePersonaDocument(markdown: string): PersonaDocument {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const preambleLines: string[] = [];
  const rawSections: Array<{ heading: string; lines: string[] }> = [];
  let current: { heading: string; lines: string[] } | null = null;

  for (const line of lines) {
    const headingMatch = line.match(/^##\s+(.+)$/);
    if (headingMatch) {
      current = { heading: headingMatch[1].trim(), lines: [] };
      rawSections.push(current);
      continue;
    }
    if (current) {
      current.lines.push(line);
    } else {
      preambleLines.push(line);
    }
  }

  let nextId = 1;
  const sections: PersonaSection[] = rawSections.map((sec) => {
    const grouped: string[] = [];
    for (const rawLine of sec.lines) {
      const trimmedRight = rawLine.replace(/\s+$/, "");
      const trimmed = trimmedRight.trim();
      if (!trimmed) continue;
      if (PLACEHOLDER_RE.test(trimmed)) continue;

      if (
        grouped.length > 0 &&
        /^\s+\S/.test(rawLine) &&
        !isTopLevelLine(trimmed)
      ) {
        grouped[grouped.length - 1] =
          `${grouped[grouped.length - 1]}\n${trimmedRight}`;
      } else if (
        grouped.length > 0 &&
        /^\s{2,}(?:[-*]|\d+\.)\s/.test(rawLine)
      ) {
        grouped[grouped.length - 1] =
          `${grouped[grouped.length - 1]}\n${trimmedRight}`;
      } else {
        grouped.push(trimmedRight);
      }
    }

    const items: PersonaItem[] = grouped.map((text) => ({
      id: nextId++,
      text,
    }));

    return {
      heading: sec.heading,
      items,
    };
  });

  const preamble = preambleLines.join("\n").trimEnd();
  return { preamble, sections };
}

/** Format `persona.md` with compact `[id]` prefixes so the LLM only emits minimal patch ops. */
export function formatPersonaForPatchPrompt(markdown: string): string {
  const doc = parsePersonaDocument(markdown);
  if (doc.sections.length === 0) {
    return markdown.trim();
  }
  return doc.sections
    .map((sec) => {
      if (sec.items.length === 0) {
        return `## ${sec.heading}\n(empty)`;
      }
      const body = sec.items
        .map((item) => `[${item.id}] ${item.text}`)
        .join("\n");
      return `## ${sec.heading}\n${body}`;
    })
    .join("\n\n");
}

function serializePersonaDocument(doc: PersonaDocument): string {
  const renderedSections: string[] = [];
  for (const sec of doc.sections) {
    const isOfflineNotes =
      normalizeHeadingKey(sec.heading) === OFFLINE_NOTES_HEADING;
    if (sec.items.length === 0) {
      if (isOfflineNotes) continue;
      renderedSections.push(`## ${sec.heading}\n- (Not yet synthesized)`);
      continue;
    }
    const body = sec.items.map((item) => item.text).join("\n");
    renderedSections.push(`## ${sec.heading}\n${body}`);
  }

  const head = doc.preamble ? `${doc.preamble}\n\n` : "";
  return `${head}${renderedSections.join("\n\n")}\n`;
}

function parsePatchOpsFromLlm(raw: string): PersonaPatchOp[] | null {
  const cleaned = raw
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;

  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
      ops?: unknown;
    };
    if (!Array.isArray(parsed.ops)) return null;

    const ops: PersonaPatchOp[] = [];
    for (const rawOp of parsed.ops) {
      if (!rawOp || typeof rawOp !== "object") continue;
      const rec = rawOp as Record<string, unknown>;
      const opType =
        typeof rec.op === "string" ? rec.op.trim().toLowerCase() : "";

      if (
        opType === "add" &&
        typeof rec.section === "string" &&
        typeof rec.text === "string"
      ) {
        const section = rec.section.replace(/^#+\s*/, "").trim();
        const text = normalizeBulletText(rec.text);
        if (section && text) {
          ops.push({ op: "add", section, text });
        }
      } else if (
        opType === "replace" &&
        typeof rec.id === "number" &&
        typeof rec.text === "string"
      ) {
        const text = normalizeBulletText(rec.text);
        if (Number.isInteger(rec.id) && text) {
          ops.push({ op: "replace", id: rec.id, text });
        }
      } else if (
        opType === "remove" &&
        typeof rec.id === "number" &&
        Number.isInteger(rec.id)
      ) {
        ops.push({ op: "remove", id: rec.id });
      }
    }
    return ops;
  } catch {
    return null;
  }
}

/**
 * Apply incremental JSON patch operations onto `currentMarkdown`.
 * Falls back safely to full Markdown if the model emitted full Markdown instead of JSON,
 * or keeps `currentMarkdown` unchanged if output is malformed.
 */
export function applyPersonaPatch(
  currentMarkdown: string,
  rawLlmOutput: string,
): ApplyPersonaPatchResult {
  const ops = parsePatchOpsFromLlm(rawLlmOutput);
  if (!ops) {
    const trimmed = rawLlmOutput.trim();
    if (
      (trimmed.startsWith("---") || trimmed.startsWith("# Digital Self")) &&
      trimmed.includes("## ")
    ) {
      return {
        markdown: trimmed.endsWith("\n") ? trimmed : `${trimmed}\n`,
        appliedOps: 0,
        usedFullRewriteFallback: true,
        parsedJson: false,
      };
    }
    return {
      markdown: currentMarkdown,
      appliedOps: 0,
      usedFullRewriteFallback: false,
      parsedJson: false,
    };
  }

  if (ops.length === 0) {
    return {
      markdown: currentMarkdown,
      appliedOps: 0,
      usedFullRewriteFallback: false,
      parsedJson: true,
    };
  }

  const doc = parsePersonaDocument(currentMarkdown);
  let nextSyntheticId =
    doc.sections.reduce((maxId, sec) => {
      for (const item of sec.items) {
        if (item.id > maxId) maxId = item.id;
      }
      return maxId;
    }, 0) + 1;

  let appliedOps = 0;

  for (const op of ops) {
    if (op.op === "replace") {
      for (const sec of doc.sections) {
        const idx = sec.items.findIndex((item) => item.id === op.id);
        if (idx !== -1) {
          sec.items[idx] = { id: op.id, text: op.text };
          appliedOps++;
          break;
        }
      }
    } else if (op.op === "remove") {
      for (const sec of doc.sections) {
        const idx = sec.items.findIndex((item) => item.id === op.id);
        if (idx !== -1) {
          sec.items.splice(idx, 1);
          appliedOps++;
          break;
        }
      }
    } else if (op.op === "add") {
      const targetKey = normalizeHeadingKey(op.section);
      let targetSection = doc.sections.find(
        (sec) => normalizeHeadingKey(sec.heading) === targetKey,
      );
      if (!targetSection) {
        targetSection = { heading: op.section, items: [] };
        doc.sections.push(targetSection);
      }
      const normalizedCandidate = op.text
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      const duplicate = targetSection.items.some(
        (item) =>
          item.text.replace(/\s+/g, " ").trim().toLowerCase() ===
          normalizedCandidate,
      );
      if (!duplicate) {
        targetSection.items.push({ id: nextSyntheticId++, text: op.text });
        appliedOps++;
      }
    }
  }

  if (appliedOps === 0) {
    return {
      markdown: currentMarkdown,
      appliedOps: 0,
      usedFullRewriteFallback: false,
      parsedJson: true,
    };
  }

  return {
    markdown: serializePersonaDocument(doc),
    appliedOps,
    usedFullRewriteFallback: false,
    parsedJson: true,
  };
}
