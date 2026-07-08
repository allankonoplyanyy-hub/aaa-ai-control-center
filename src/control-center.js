import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { config } from "./config.js";
import { loadKnowledgeBase } from "./knowledge/knowledge-base.js";
import { clearSystemPromptCache } from "./ai/ai-manager.js";
import { parseJson } from "./utils/http.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const publicDir = path.join(projectRoot, "public");

const editableFiles = {
  company: path.join(projectRoot, "knowledge", "company.md"),
  niches: path.join(projectRoot, "knowledge", "niches.json"),
  prompt: path.join(projectRoot, "prompts", "system-prompt.md")
};

const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8"
};

export async function serveControlCenter(req, res) {
  if (req.method !== "GET") return false;
  const url = new URL(req.url, "http://localhost");
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/webhooks/")) return false;

  let pathname = decodeURIComponent(url.pathname);
  if (pathname === "/") pathname = "/index.html";
  if (!["/index.html", "/commercial.html", "/outbound.html", "/styles.css", "/app.js", "/widget.js", "/site-config.js"].includes(pathname)) return false;

  const file = path.join(publicDir, pathname.slice(1));
  const ext = path.extname(file);
  const content = await fs.readFile(file);
  res.writeHead(200, {
    "content-type": contentTypes[ext] || "application/octet-stream",
    "cache-control": "no-store"
  });
  res.end(content);
  return true;
}

export async function readControlCenter() {
  const [company, nichesRaw, prompt] = await Promise.all([
    readText(editableFiles.company),
    readText(editableFiles.niches),
    readText(editableFiles.prompt)
  ]);

  return {
    version: "2.2.0-internal-control-center",
    company: config.company,
    runtime: {
      env: config.env,
      port: config.port,
      publicBaseUrl: config.publicBaseUrl,
      processMode: config.processMode,
      aiMode: config.openai.apiKey ? "openai" : "demo",
      autoSendReplies: config.channels.autoSendReplies
    },
    integrations: {
      instagram: Boolean(config.channels.instagram.replyUrl || config.metaAppSecret),
      whatsapp: Boolean(config.channels.whatsapp.replyUrl || config.channels.whatsapp.cloudAccessToken),
      bitrix24: Boolean(config.bitrix24.webhookUrl),
      telegram: Boolean(config.telegram.botToken && config.telegram.managerChatId),
      openai: Boolean(config.openai.apiKey)
    },
    security: {
      adminProtected: Boolean(config.webhookSecret),
      requireWebhookSignature: config.requireWebhookSignature,
      metaSignature: Boolean(config.metaAppSecret),
      verifyTokenSet: config.webhookVerifyToken !== "change_me_verify_token",
      genericWebhookSecret: Boolean(config.providerWebhookSecret)
    },
    endpoints: {
      health: `${config.publicBaseUrl}/health`,
      demo: `${config.publicBaseUrl}/api/demo/message`,
      genericWebhook: `${config.publicBaseUrl}/webhooks/generic`,
      instagramWebhook: `${config.publicBaseUrl}/webhooks/instagram`,
      whatsappWebhook: `${config.publicBaseUrl}/webhooks/whatsapp`,
      metaVerify: `${config.publicBaseUrl}/webhooks/meta`
    },
    knowledge: {
      company,
      niches: safeJson(nichesRaw, {}),
      nichesRaw,
      prompt
    }
  };
}

export async function saveControlCenter(rawBody) {
  const payload = parseJson(rawBody);
  const updates = [];

  if (typeof payload.company === "string") {
    updates.push(fs.writeFile(editableFiles.company, payload.company.slice(0, 80_000), "utf8"));
  }

  if (typeof payload.prompt === "string") {
    updates.push(fs.writeFile(editableFiles.prompt, payload.prompt.slice(0, 80_000), "utf8"));
    clearSystemPromptCache();
  }

  if (typeof payload.nichesRaw === "string") {
    const parsed = safeJson(payload.nichesRaw, null);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const error = new Error("nichesRaw must be valid JSON object");
      error.statusCode = 422;
      throw error;
    }
    updates.push(fs.writeFile(editableFiles.niches, `${JSON.stringify(parsed, null, 2)}\n`, "utf8"));
  }

  await Promise.all(updates);
  await loadKnowledgeBase(true);
  return readControlCenter();
}

async function readText(file) {
  try {
    return stripBom(await fs.readFile(file, "utf8"));
  } catch {
    return "";
  }
}

function safeJson(value, fallback) {
  try {
    return JSON.parse(stripBom(value) || "{}");
  } catch {
    return fallback;
  }
}

function stripBom(value) {
  return String(value || "").replace(/^\uFEFF/, "");
}



