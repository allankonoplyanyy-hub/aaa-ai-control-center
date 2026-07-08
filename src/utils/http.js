import { config } from "../config.js";

const DEFAULT_RESPONSE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()"
};

/**
 * Reads the raw request body as a string, enforcing the configured size limit.
 * The raw form is required for HMAC signature verification (Meta X-Hub-Signature-256).
 */
export function readRawBody(req, maxBytes = config.maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error("Body is too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Parses a raw JSON string, throwing a 400 on invalid JSON. */
export function parseJson(raw) {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

/** Back-compatible helper: read + parse JSON in one step. */
export async function readJson(req) {
  return parseJson(await readRawBody(req));
}

export function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    ...DEFAULT_RESPONSE_HEADERS,
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders
  });
  res.end(body);
}

export function sendText(res, statusCode, text, extraHeaders = {}) {
  res.writeHead(statusCode, {
    ...DEFAULT_RESPONSE_HEADERS,
    "content-type": "text/plain; charset=utf-8",
    ...extraHeaders
  });
  res.end(text);
}

export function getUrl(req) {
  return new URL(req.url, "http://localhost");
}

export function methodPath(req) {
  const url = getUrl(req);
  return `${req.method} ${url.pathname}`;
}

/**
 * Parses `?limit=&offset=` into a safe, bounded window. Protects list endpoints
 * from unbounded reads: limit is clamped to [1, max] (default `def`), offset to
 * [0, maxOffset]. Invalid/absent values fall back to defaults вЂ” never throws.
 */
export function parsePagination(url, { def = 50, max = 200, maxOffset = 100_000 } = {}) {
  const sp = url.searchParams;
  const rawLimit = Number(sp.get("limit"));
  const rawOffset = Number(sp.get("offset"));
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), max) : def;
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.min(Math.floor(rawOffset), maxOffset) : 0;
  return { limit, offset };
}




