/**
 * Mailer abstraction. Transactional email for verification + password reset.
 *
 * Adapters, chosen automatically:
 *   - "resend"  when RESEND_API_KEY is set (HTTP API, no npm dependency)
 *   - "console" otherwise (dev/test): logs the message, never sends externally
 *
 * SMTP (SMTP_URL) is recognized but needs a transport library (nodemailer) that
 * is intentionally NOT a dependency yet — it falls back to console and logs a hint.
 * Tests must never send real email: with no RESEND_API_KEY the console adapter is
 * used, and `_sentMailForTest()` exposes what would have been sent.
 */
import { config } from "../config.js";
import { logger } from "../utils/logger.js";

const sentForTest = [];
function capture(message) {
  sentForTest.push({ ...message, at: new Date().toISOString() });
  if (sentForTest.length > 100) sentForTest.shift();
}

export function mailerAdapter() {
  if (config.email.resendApiKey) return "resend";
  if (config.email.smtpUrl) return "smtp";
  return "console";
}

/**
 * Sends an email. Returns { ok, adapter }. Never throws on transport failure —
 * auth flows must not 500 because email is down; failures are logged.
 */
export async function sendMail({ to, subject, text, html }) {
  const message = { to, from: config.email.from, subject, text: text || "", html: html || "" };
  capture(message);
  const adapter = mailerAdapter();

  if (adapter === "resend") {
    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${config.email.resendApiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from: config.email.from, to, subject, text: message.text, html: html || undefined })
      });
      if (!r.ok) { logger.warn("mail.resend_failed", { to, subject, status: r.status }); return { ok: false, adapter }; }
      return { ok: true, adapter };
    } catch (e) {
      logger.warn("mail.resend_error", { to, subject, error: String(e?.message || e) });
      return { ok: false, adapter };
    }
  }

  if (adapter === "smtp") {
    // SMTP transport (nodemailer) is not a dependency yet — log and fall through.
    logger.info("mail.smtp_pending", { to, subject, note: "SMTP_URL set but no transport wired; add nodemailer or use RESEND_API_KEY" });
    return { ok: true, adapter: "console" };
  }

  // Dev/console adapter — never leaves the machine.
  logger.info("mail.dev", { to, subject, preview: message.text.slice(0, 240) });
  return { ok: true, adapter: "console" };
}

/** Test-only inspection of captured messages (never used in request handlers). */
export function _sentMailForTest() { return sentForTest.slice(); }
export function _clearSentMailForTest() { sentForTest.length = 0; }
