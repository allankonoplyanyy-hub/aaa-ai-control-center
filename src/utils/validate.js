/**
 * Validation helpers for inbound payloads and normalized messages.
 * Errors carry a statusCode so the HTTP layer can map them to 400/422.
 */

export class ValidationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "ValidationError";
    this.statusCode = 422;
    this.details = details;
  }
}

const MAX_TEXT_LENGTH = 8000;
const MAX_ID_LENGTH = 256;

// Strip C0/C1 control chars but keep tab (0x09), newline (0x0A) and carriage return (0x0D).
const CONTROL_CHARS = new RegExp("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F]", "g");

/** A raw webhook body must be a non-null JSON object (not an array / primitive). */
export function assertObjectPayload(payload) {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ValidationError("Payload must be a JSON object", { received: typeofLabel(payload) });
  }
  return payload;
}

/** Trims, length-caps and strips control characters from free text. */
export function cleanText(value) {
  const str = String(value ?? "")
    .replace(CONTROL_CHARS, "")
    .trim();
  return str.slice(0, MAX_TEXT_LENGTH);
}

/** Coerces an id-like value to a safe, bounded string. */
export function cleanId(value, fallback = "") {
  const str = String(value ?? "").replace(CONTROL_CHARS, "").trim();
  if (!str) return fallback;
  return str.slice(0, MAX_ID_LENGTH);
}

/**
 * Validates a normalized message right before it enters business logic.
 * Returns { valid, reason }. `text` may legitimately be empty (status/echo events).
 */
export function validateNormalizedMessage(message) {
  if (!message || typeof message !== "object") {
    return { valid: false, reason: "message is not an object" };
  }
  if (!message.channel) {
    return { valid: false, reason: "missing channel" };
  }
  if (!message.userId || message.userId.startsWith("unknown_")) {
    return { valid: false, reason: "missing or unknown userId" };
  }
  if (!message.messageId) {
    return { valid: false, reason: "missing messageId" };
  }
  if (typeof message.text !== "string" || message.text.length > MAX_TEXT_LENGTH) {
    return { valid: false, reason: "invalid or too long text" };
  }
  return { valid: true };
}

/** Extracts a normalized phone (digits, optional leading +) or "" if none found. */
export function extractPhone(text) {
  const match = String(text || "").match(/(\+?\d[\d\s\-()]{7,}\d)/);
  if (!match) return "";
  const digits = match[1].replace(/[^\d+]/g, "");
  return digits.length >= 9 ? digits : "";
}

function typeofLabel(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
