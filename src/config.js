import crypto from "crypto";

export const config = {
  env: process.env.NODE_ENV || "development",
  port: numberFromEnv("PORT", 4300),
  publicBaseUrl: process.env.PUBLIC_BASE_URL || "http://localhost:4300",
  appBaseUrl: process.env.APP_BASE_URL || process.env.PUBLIC_BASE_URL || "http://localhost:4300",

  // ---- Multi-tenant production foundation (100 companies) ----
  // storageMode: "memory" (dev/test, no external deps) | "postgres" (production)
  storageMode: oneOf(process.env.STORAGE_MODE, ["memory", "postgres"], process.env.DATABASE_URL ? "postgres" : "memory"),
  // queueMode: "memory" (in-process) | "postgres" (durable) | "redis" (BullMQ, future)
  queueMode: oneOf(process.env.QUEUE_MODE, ["memory", "postgres", "redis"], process.env.DATABASE_URL ? "postgres" : "memory"),
  databaseUrl: process.env.DATABASE_URL || "",
  redisUrl: process.env.REDIS_URL || "",
  worker: {
    enabled: boolFromEnv("WORKER_ENABLED", true),
    concurrency: numberFromEnv("WORKER_CONCURRENCY", 5),
    pollIntervalMs: numberFromEnv("WORKER_POLL_INTERVAL_MS", 500)
  },
  jwtSecret: process.env.JWT_SECRET || "",
  sessionSecret: process.env.SESSION_SECRET || "",
  // 32-byte key (hex/base64) for company secret encryption at rest. If empty, the
  // secrets repo stores values reversibly-obfuscated and flags encryption as TODO.
  secretsEncryptionKey: process.env.SECRETS_ENCRYPTION_KEY || "",

  // Webhook security
  webhookVerifyToken: process.env.WEBHOOK_VERIFY_TOKEN || "change_me_verify_token",
  webhookSecret: process.env.WEBHOOK_SECRET || "",
  metaAppSecret: process.env.META_APP_SECRET || "",
  // Shared secret for generic provider webhooks (header x-aaa-provider-secret).
  providerWebhookSecret: process.env.PROVIDER_WEBHOOK_SECRET || "",
  // Require signature/secret on inbound webhooks. Strongly recommended in production.
  requireWebhookSignature: boolFromEnv("REQUIRE_WEBHOOK_SIGNATURE", false),

  // Request limits / hardening
  maxBodyBytes: numberFromEnv("MAX_BODY_BYTES", 1_000_000),
  trustProxy: boolFromEnv("TRUST_PROXY", false),

  rateLimit: {
    enabled: boolFromEnv("RATE_LIMIT_ENABLED", true),
    windowMs: numberFromEnv("RATE_LIMIT_WINDOW_MS", 60_000),
    max: numberFromEnv("RATE_LIMIT_MAX", 60)
  },

  auth: {
    loginWindowMs: numberFromEnv("AUTH_LOGIN_WINDOW_MS", 15 * 60 * 1000),
    loginMax: numberFromEnv("AUTH_LOGIN_MAX", 8)
  },

  // ---- Security hardening ----
  // CSP + security response headers. HSTS only makes sense over HTTPS, so it
  // defaults on in production and off elsewhere (breaking dev http otherwise).
  security: {
    cspEnabled: boolFromEnv("CSP_ENABLED", true),
    hstsEnabled: boolFromEnv("HSTS_ENABLED", (process.env.NODE_ENV || "development") === "production"),
    hstsMaxAge: numberFromEnv("HSTS_MAX_AGE", 31_536_000)
  },
  // Transactional email (verification + password reset). No real send until a
  // transport is configured; the dev/console adapter just logs (see services/mailer.js).
  email: {
    from: process.env.MAIL_FROM || "AAA AI <no-reply@aaa-ai.local>",
    smtpUrl: process.env.SMTP_URL || "",
    resendApiKey: process.env.RESEND_API_KEY || "",
    verificationRequired: boolFromEnv("EMAIL_VERIFICATION_REQUIRED", false),
    tokenTtlMinutes: numberFromEnv("EMAIL_TOKEN_TTL_MIN", 60)
  },
  // Registration bot protection. Provider abstraction (services/captcha.js): "none"
  // skips (dev), turnstile/hcaptcha verify server-side when a secret is present.
  captcha: {
    provider: oneOf(process.env.CAPTCHA_PROVIDER, ["none", "turnstile", "hcaptcha"], "none"),
    secret: process.env.CAPTCHA_SECRET || "",
    siteKey: process.env.CAPTCHA_SITE_KEY || "",
    required: boolFromEnv("CAPTCHA_REQUIRED", false)
  },

  // Browser session mode (HttpOnly cookie + CSRF double-submit). Bearer tokens
  // keep working unchanged; these only govern the cookie flavour.
  session: {
    cookieName: process.env.SESSION_COOKIE_NAME || "aaa_session",
    ttlSec: numberFromEnv("SESSION_TTL_SEC", 12 * 60 * 60),
    csrfCookieName: process.env.CSRF_COOKIE_NAME || "aaa_csrf",
    // Header names arrive lowercased in Node's req.headers.
    csrfHeaderName: (process.env.CSRF_HEADER_NAME || "x-aaa-csrf").toLowerCase(),
    // Secure by default in production (HTTPS); overridable for exotic setups.
    cookieSecure: boolFromEnv("COOKIE_SECURE", (process.env.NODE_ENV || "development") === "production")
  },

  dedup: {
    enabled: boolFromEnv("DEDUP_ENABLED", true),
    ttlMs: numberFromEnv("DEDUP_TTL_MS", 24 * 60 * 60 * 1000)
  },

  // inline = process synchronously and return full result (back-compatible default)
  // async  = ACK 200 fast for Meta webhooks, then process in background queue
  processMode: oneOf(process.env.PROCESS_MODE, ["inline", "async"], "inline"),

  queue: {
    concurrency: numberFromEnv("QUEUE_CONCURRENCY", 4),
    maxRetries: numberFromEnv("OUTBOUND_MAX_RETRIES", 3),
    baseDelayMs: numberFromEnv("OUTBOUND_RETRY_BASE_MS", 500),
    timeoutMs: numberFromEnv("OUTBOUND_TIMEOUT_MS", 15_000)
  },

  logging: {
    level: oneOf(process.env.LOG_LEVEL, ["debug", "info", "warn", "error", "silent"], "info"),
    pretty: boolFromEnv("LOG_PRETTY", false)
  },

  storage: {
    dir: process.env.DATA_DIR || "data",
    maxEvents: numberFromEnv("MAX_EVENTS", 5000)
  },

  knowledge: {
    dir: process.env.KNOWLEDGE_DIR || "knowledge"
  },

  company: {
    name: process.env.COMPANY_NAME || "AAA AI",
    niche: process.env.COMPANY_NICHE || "general",
    managerName: process.env.MANAGER_NAME || "AAA AI sales manager",
    language: process.env.DEFAULT_LANGUAGE || "ru"
  },

  openai: {
    apiKey: process.env.OPENAI_API_KEY || "",
    model: process.env.OPENAI_MODEL || "gpt-4o-mini",
    temperature: floatFromEnv("OPENAI_TEMPERATURE", 0.35),
    maxTokens: numberFromEnv("OPENAI_MAX_TOKENS", 700),
    timeoutMs: numberFromEnv("OPENAI_TIMEOUT_MS", 25_000),
    maxRetries: numberFromEnv("OPENAI_MAX_RETRIES", 2),
    historyLimit: numberFromEnv("OPENAI_HISTORY_LIMIT", 10)
  },

  channels: {
    autoSendReplies: boolFromEnv("AUTO_SEND_REPLIES", false),
    instagram: {
      replyUrl: process.env.INSTAGRAM_REPLY_URL || "",
      token: process.env.INSTAGRAM_PROVIDER_TOKEN || ""
    },
    whatsapp: {
      replyUrl: process.env.WHATSAPP_REPLY_URL || "",
      token: process.env.WHATSAPP_PROVIDER_TOKEN || "",
      cloudAccessToken: process.env.WHATSAPP_ACCESS_TOKEN || "",
      phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || "",
      graphApiVersion: process.env.WHATSAPP_GRAPH_API_VERSION || "v20.0"
    }
  },

  bitrix24: {
    webhookUrl: process.env.BITRIX24_WEBHOOK_URL || "",
    assignedById: process.env.BITRIX24_ASSIGNED_BY_ID || "",
    minLeadScore: numberFromEnv("BITRIX24_MIN_LEAD_SCORE", 0)
  },

  telegram: {
    botToken: process.env.TELEGRAM_BOT_TOKEN || "",
    managerChatId: process.env.TELEGRAM_MANAGER_CHAT_ID || ""
  }
};

/**
 * Validates configuration at boot. Returns a list of human-readable warnings.
 * In production, insecure defaults are surfaced loudly so they are not shipped by accident.
 */
export function validateConfig(cfg = config) {
  const warnings = [];
  const isProd = cfg.env === "production";

  if (cfg.webhookVerifyToken === "change_me_verify_token") {
    warnings.push("WEBHOOK_VERIFY_TOKEN is using the default value - set a unique token.");
  }
  if (!cfg.webhookSecret) {
    warnings.push("WEBHOOK_SECRET is empty - admin endpoints (/api/*) are UNPROTECTED.");
  }
  if (!cfg.metaAppSecret && (cfg.channels.instagram.replyUrl || cfg.channels.whatsapp.cloudAccessToken)) {
    warnings.push("META_APP_SECRET is empty - Meta webhook signatures cannot be verified.");
  }
  if (isProd && !cfg.requireWebhookSignature) {
    warnings.push("REQUIRE_WEBHOOK_SIGNATURE=false in production - inbound webhooks are not cryptographically verified.");
  }
  if (isProd && cfg.publicBaseUrl.startsWith("http://")) {
    warnings.push("PUBLIC_BASE_URL is not HTTPS in production.");
  }
  if (cfg.channels.autoSendReplies && !cfg.openai.apiKey) {
    warnings.push("AUTO_SEND_REPLIES=true but OPENAI_API_KEY is empty - clients will receive demo replies.");
  }
  if (isProd && cfg.email.verificationRequired && !cfg.email.smtpUrl && !cfg.email.resendApiKey) {
    warnings.push("EMAIL_VERIFICATION_REQUIRED=true but no email transport (SMTP_URL/RESEND_API_KEY) - users cannot receive verification links.");
  }
  if (isProd && cfg.captcha.required && (cfg.captcha.provider === "none" || !cfg.captcha.secret)) {
    warnings.push("CAPTCHA_REQUIRED=true but captcha provider/secret is not configured - registration will be blocked.");
  }
  return warnings;
}

/** Constant-time string comparison to avoid timing attacks on secrets. */
export function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ""), "utf8");
  const bufB = Buffer.from(String(b ?? ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function numberFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function floatFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function boolFromEnv(name, fallback) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

function oneOf(value, allowed, fallback) {
  const v = String(value || "").toLowerCase();
  return allowed.includes(v) ? v : fallback;
}


