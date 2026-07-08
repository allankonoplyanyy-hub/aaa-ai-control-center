import { config } from "../config.js";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

const SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._-]+/gi,
  /sk-[A-Za-z0-9._-]+/g, // OpenAI keys
  /bot\d+:[A-Za-z0-9._-]+/g, // Telegram bot tokens
  /\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, // Telegram bot tokens (raw form, no "bot" prefix)
  /\/rest\/\d+\/[A-Za-z0-9]+/g, // Bitrix24 inbound webhook codes
  /\bEAA[A-Za-z0-9]{20,}\b/g, // Meta / WhatsApp Cloud access tokens
  // AAA session tokens (compact JWT-like: b64url.b64url.b64url)
  /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g,
  // Cookie material (session + csrf) in headers or document.cookie dumps
  /((?:aaa_session|aaa_csrf)=)[^;"\s]+/gi,
  /("cookie"\s*:\s*")[^"]+(")/gi,
  // JSON/query fields that carry secret material. Tolerates escaped quotes
  // (\"key\":\"value\") so secrets inside nested stringified JSON are caught too.
  /(\\?"?(?:api[_-]?key|token|secret|authorization|access[_-]?token|password|current[_-]?password|new[_-]?password|csrf[_-]?token|webhook[_-]?url)\\?"?\s*[:=]\s*\\?")[^"\\]+(\\?")/gi
];

/** Removes obvious secret material from any string before it reaches logs. */
export function redact(value) {
  let str = typeof value === "string" ? value : safeStringify(value);
  for (const pattern of SECRET_PATTERNS) {
    // replace() callback args are (match, ...captureGroups, offset, string):
    // slice off the trailing offset/string so a group-less pattern cannot glue
    // the numeric offset + the whole input into the output (string explosion).
    str = str.replace(pattern, (...args) => {
      const groups = args.slice(1, -2).filter((g) => typeof g === "string");
      if (groups.length >= 2) return `${groups[0]}[REDACTED]${groups[1]}`; // "key":"[REDACTED]"
      if (groups.length === 1) return `${groups[0]}[REDACTED]`; // cookie pairs: name=[REDACTED]
      return "[REDACTED]";
    });
  }
  return str;
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function emit(level, message, meta) {
  if (LEVELS[level] < LEVELS[config.logging.level]) return;

  const record = {
    ts: new Date().toISOString(),
    level,
    msg: message,
    ...(meta && typeof meta === "object" ? meta : meta !== undefined ? { meta } : {})
  };

  const line = redact(record);
  const stream = level === "error" || level === "warn" ? process.stderr : process.stdout;

  if (config.logging.pretty) {
    stream.write(`[${record.ts}] ${level.toUpperCase()} ${message} ${redact(meta ?? "")}\n`);
  } else {
    stream.write(`${line}\n`);
  }
}

export const logger = {
  debug: (msg, meta) => emit("debug", msg, meta),
  info: (msg, meta) => emit("info", msg, meta),
  warn: (msg, meta) => emit("warn", msg, meta),
  error: (msg, meta) => emit("error", msg, meta)
};
