import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

export const DEFAULT_APPEND_TEMPLATE = "- {{YYYY-MM-DD HH:mm}} {{text}}";

const appendQueues = new Map<string, Promise<unknown>>();
const BLOCKED_URL_SCHEMES = new Set(["file", "javascript", "data", "vbscript"]);

export function formatTimeParts(unixSec?: number): {
  date: string;
  time: string;
  timeSec: string;
  datetime: string;
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
} {
  const targetDate = unixSec ? new Date(unixSec * 1000) : new Date();
  const timeZone = process.env.TZ?.trim() || "Asia/Seoul";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(targetDate);
    const get = (type: string) =>
      parts.find((p) => p.type === type)?.value || "00";
    const year = get("year");
    const month = get("month");
    const day = get("day");
    const hourRaw = get("hour");
    const hour = hourRaw === "24" ? "00" : hourRaw;
    const minute = get("minute");
    const second = get("second");
    const date = `${year}-${month}-${day}`;
    const time = `${hour}:${minute}`;
    return {
      date,
      time,
      timeSec: `${time}:${second}`,
      datetime: `${date} ${time}`,
      year,
      month,
      day,
      hour,
      minute,
      second,
    };
  } catch {
    const year = String(targetDate.getFullYear());
    const month = String(targetDate.getMonth() + 1).padStart(2, "0");
    const day = String(targetDate.getDate()).padStart(2, "0");
    const hour = String(targetDate.getHours()).padStart(2, "0");
    const minute = String(targetDate.getMinutes()).padStart(2, "0");
    const second = String(targetDate.getSeconds()).padStart(2, "0");
    const date = `${year}-${month}-${day}`;
    const time = `${hour}:${minute}`;
    return {
      date,
      time,
      timeSec: `${time}:${second}`,
      datetime: `${date} ${time}`,
      year,
      month,
      day,
      hour,
      minute,
      second,
    };
  }
}

export function formatInboxEntryLine(
  lineTemplate: string,
  text: string,
  unixSec?: number,
): string {
  const template = lineTemplate.trim() || DEFAULT_APPEND_TEMPLATE;
  const cleanText = text.trim();
  const isListItem =
    template.trimStart().startsWith("- ") ||
    template.trimStart().startsWith("* ");

  const formattedText =
    isListItem && cleanText.includes("\n")
      ? cleanText
          .split(/\r?\n/)
          .map((line, idx) =>
            idx === 0 ? line.trimEnd() : `  ${line.trimEnd()}`,
          )
          .join("\n")
      : cleanText;

  const { date, time, timeSec, datetime } = formatTimeParts(unixSec);

  let rendered = template
    .replaceAll("{{YYYY-MM-DD HH:mm}}", datetime)
    .replaceAll("{{datetime}}", datetime)
    .replaceAll("{{YYYY-MM-DD}}", date)
    .replaceAll("{{date}}", date)
    .replaceAll("{{HH:mm:ss}}", timeSec)
    .replaceAll("{{HH:mm}}", time)
    .replaceAll("{{time}}", time);

  if (rendered.includes("{{text}}") || rendered.includes("${output}")) {
    rendered = rendered
      .replaceAll("{{text}}", formattedText)
      .replaceAll("${output}", formattedText);
  } else if (formattedText) {
    if (!rendered.endsWith(" ")) rendered += " ";
    rendered += formattedText;
  }

  return rendered;
}

function appendFileSyncSafe(
  filePath: string,
  lineTemplate: string,
  text: string,
  unixSec?: number,
): { fileName: string; entryLine: string } {
  const resolved = filePath.trim();
  if (!resolved) {
    throw new Error("OBSIDIAN_INBOX_PATH is not configured");
  }
  const cleanText = text.trim();
  if (!cleanText) {
    throw new Error("Inbox text cannot be empty");
  }

  const dir = dirname(resolved);
  if (dir && !existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const entryLine = formatInboxEntryLine(lineTemplate, cleanText, unixSec);

  let needsLeadingNewline = false;
  if (existsSync(resolved)) {
    const size = statSync(resolved).size;
    if (size > 0) {
      const rfd = openSync(resolved, "r");
      try {
        const buf = Buffer.alloc(1);
        readSync(rfd, buf, 0, 1, size - 1);
        needsLeadingNewline = buf[0] !== 0x0a;
      } finally {
        closeSync(rfd);
      }
    }
  }

  const payload = Buffer.from(
    `${needsLeadingNewline ? "\n" : ""}${entryLine}\n`,
    "utf8",
  );
  const wfd = openSync(resolved, "a");
  try {
    writeSync(wfd, payload, 0, payload.length);
    fsyncSync(wfd);
  } finally {
    closeSync(wfd);
  }

  return {
    fileName: basename(resolved),
    entryLine,
  };
}

export function expandDateTokens(template: string, unixSec?: number): string {
  const { date, time, timeSec, datetime, year, month, day, hour, minute } =
    formatTimeParts(unixSec);
  return template
    .replaceAll("{{YYYY-MM-DD HH:mm}}", datetime)
    .replaceAll("{{datetime}}", datetime)
    .replaceAll("{{YYYY-MM-DD}}", date)
    .replaceAll("{{date}}", date)
    .replaceAll("{{YYYY}}", year)
    .replaceAll("{{MM}}", month)
    .replaceAll("{{DD}}", day)
    .replaceAll("{{HH:mm:ss}}", timeSec)
    .replaceAll("{{HH:mm}}", time)
    .replaceAll("{{time}}", time)
    .replaceAll("{{HH}}", hour)
    .replaceAll("{{mm}}", minute);
}

/**
 * Resolves a rule's relative `targetPath` safely inside `vaultRoot` (or falls
 * back to `defaultInboxPath` when omitted). Blocks directory traversal outside
 * `vaultRoot`.
 */
export function resolveSafeTargetFilePath(
  vaultRoot: string,
  defaultInboxPath: string,
  targetPath?: string | null,
  unixSec?: number,
): { resolvedPath: string; relativePath: string } | { error: string } {
  const cleanDefault = defaultInboxPath.trim();
  const root = vaultRoot.trim()
    ? resolve(vaultRoot.trim())
    : cleanDefault
      ? dirname(resolve(cleanDefault))
      : "";

  const rawTarget = (targetPath ?? "").trim();
  if (!rawTarget) {
    if (!cleanDefault) {
      return { error: "inbox_path_not_configured" };
    }
    const expandedDefault = expandDateTokens(cleanDefault, unixSec);
    const absDefault = resolve(expandedDefault);
    const rel = root ? relative(root, absDefault) : basename(absDefault);
    return {
      resolvedPath: absDefault,
      relativePath: rel && !rel.startsWith("..") ? rel : basename(absDefault),
    };
  }

  const expanded = expandDateTokens(rawTarget, unixSec);
  if (!root) {
    if (!isAbsolute(expanded)) {
      return { error: "vault_root_not_configured" };
    }
    return {
      resolvedPath: resolve(expanded),
      relativePath: basename(expanded),
    };
  }

  const candidate = isAbsolute(expanded)
    ? resolve(expanded)
    : resolve(root, expanded);
  const rel = relative(root, candidate);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    return { error: "target_path_outside_vault_root" };
  }

  return {
    resolvedPath: candidate,
    relativePath: rel,
  };
}

/**
 * Validates and renders an app URL template (e.g. `things:///add?title={{text}}`
 * or `https://hooks.example.com/...`) with URL-encoded placeholders.
 */
export function renderUrlTemplate(
  urlTemplate: string,
  text: string,
  rawText?: string | null,
  unixSec?: number,
): { url: string; scheme: string } | { error: string } {
  const template = urlTemplate.trim();
  if (!template) {
    return { error: "app_url_template_empty" };
  }

  const schemeMatch = template.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (!schemeMatch) {
    return { error: "invalid_url_scheme" };
  }
  const scheme = schemeMatch[1].toLowerCase();
  if (BLOCKED_URL_SCHEMES.has(scheme)) {
    return { error: `blocked_url_scheme:${scheme}` };
  }

  const cleanText = text.trim();
  const cleanRaw = (rawText ?? cleanText).trim();
  const { date, time, timeSec, datetime } = formatTimeParts(unixSec);

  let rendered = template
    .replaceAll("{{text}}", encodeURIComponent(cleanText))
    .replaceAll("${output}", encodeURIComponent(cleanText))
    .replaceAll("{{raw_text}}", encodeURIComponent(cleanRaw))
    .replaceAll("{{YYYY-MM-DD HH:mm}}", encodeURIComponent(datetime))
    .replaceAll("{{datetime}}", encodeURIComponent(datetime))
    .replaceAll("{{YYYY-MM-DD}}", encodeURIComponent(date))
    .replaceAll("{{date}}", encodeURIComponent(date))
    .replaceAll("{{HH:mm:ss}}", encodeURIComponent(timeSec))
    .replaceAll("{{HH:mm}}", encodeURIComponent(time))
    .replaceAll("{{time}}", encodeURIComponent(time));

  if (
    !template.includes("{{text}}") &&
    !template.includes("${output}") &&
    !template.startsWith("http://") &&
    !template.startsWith("https://") &&
    cleanText
  ) {
    const sep = rendered.includes("?") ? "&text=" : "?text=";
    rendered = `${rendered}${sep}${encodeURIComponent(cleanText)}`;
  }

  return { url: rendered, scheme };
}

export function appendToTargetFile(
  filePath: string,
  lineTemplate: string,
  text: string,
  unixSec?: number,
): Promise<{ fileName: string; entryLine: string }> {
  const key = resolve(filePath.trim());
  const prev = appendQueues.get(key) ?? Promise.resolve();
  const task = prev.then(() =>
    appendFileSyncSafe(key, lineTemplate, text, unixSec),
  );
  appendQueues.set(
    key,
    task.catch(() => undefined),
  );
  return task;
}

export const appendToObsidianInbox = appendToTargetFile;

/**
 * Lists `.md` and `.txt` files inside `vaultRoot` (up to `maxFiles`) as clean
 * forward-slash relative paths, skipping hidden folders such as `.obsidian` or `.git`.
 */
export function listVaultFiles(
  vaultRoot: string,
  defaultInboxPath: string,
  maxFiles = 300,
): string[] {
  const cleanDefault = defaultInboxPath.trim();
  const root = vaultRoot.trim()
    ? resolve(vaultRoot.trim())
    : cleanDefault
      ? dirname(resolve(cleanDefault))
      : "";
  if (!root || !existsSync(root)) return [];

  const results: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 5 || results.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const fullPath = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) {
        const rel = relative(root, fullPath).replace(/\\/g, "/");
        if (rel && !rel.startsWith("..")) {
          results.push(rel);
        }
      }
    }
  };

  walk(root, 0);
  results.sort((a, b) => {
    const aDepth = a.split("/").length;
    const bDepth = b.split("/").length;
    if (aDepth !== bDepth) return aDepth - bDepth;
    return a.localeCompare(b);
  });
  return results;
}
