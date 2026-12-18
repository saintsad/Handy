import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname } from "node:path";

export const DEFAULT_APPEND_TEMPLATE = "- {{YYYY-MM-DD HH:mm}} {{text}}";

let appendQueue: Promise<unknown> = Promise.resolve();

export function formatTimeParts(unixSec?: number): {
  date: string;
  time: string;
  timeSec: string;
  datetime: string;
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
    };
  } catch {
    const y = targetDate.getFullYear();
    const m = String(targetDate.getMonth() + 1).padStart(2, "0");
    const d = String(targetDate.getDate()).padStart(2, "0");
    const hh = String(targetDate.getHours()).padStart(2, "0");
    const mm = String(targetDate.getMinutes()).padStart(2, "0");
    const ss = String(targetDate.getSeconds()).padStart(2, "0");
    const date = `${y}-${m}-${d}`;
    const time = `${hh}:${mm}`;
    return {
      date,
      time,
      timeSec: `${time}:${ss}`,
      datetime: `${date} ${time}`,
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

export function appendToObsidianInbox(
  filePath: string,
  lineTemplate: string,
  text: string,
  unixSec?: number,
): Promise<{ fileName: string; entryLine: string }> {
  const task = appendQueue.then(() =>
    appendFileSyncSafe(filePath, lineTemplate, text, unixSec),
  );
  appendQueue = task.catch(() => undefined);
  return task;
}
