/**
 * Runtime settings overlay.
 * Lets the owner configure channels / CRM / OpenAI from the panel instead of
 * editing .env. Overrides are applied onto the live `config` singleton (which
 * every consumer reads at call time) and persisted to data/settings.json.
 *
 * Secrets are never returned to the client - only an `isSet` flag. Empty values
 * in a save payload mean "leave unchanged".
 */
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { config } from "./config.js";
import { parseJson } from "./utils/http.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const settingsFile = path.join(projectRoot, config.storage.dir, "settings.json");
let persistedSettings = {};

const FIELDS = [
  { key: "openai.apiKey", group: "openai", label: "OpenAI API Key", secret: true, placeholder: "sk-..." },
  { key: "openai.model", group: "openai", label: "Модель", placeholder: "gpt-4o-mini" },
  { key: "channels.autoSendReplies", group: "behavior", label: "Авто-отправка ответов клиенту", type: "bool" },
  { key: "channels.instagram.replyUrl", group: "instagram", label: "Reply URL (провайдер)", placeholder: "https://..." },
  { key: "channels.instagram.token", group: "instagram", label: "Provider token", secret: true },
  { key: "metaAppSecret", group: "instagram", label: "Meta App Secret (подпись webhook)", secret: true },
  { key: "channels.whatsapp.cloudAccessToken", group: "whatsapp", label: "Cloud access token", secret: true },
  { key: "channels.whatsapp.phoneNumberId", group: "whatsapp", label: "Phone number ID", placeholder: "1234567890" },
  { key: "channels.whatsapp.replyUrl", group: "whatsapp", label: "Reply URL (провайдер)", placeholder: "https://..." },
  { key: "channels.whatsapp.token", group: "whatsapp", label: "Provider token", secret: true },
  { key: "providerWebhookSecret", group: "website", label: "Webhook secret сайта", secret: true },
  { key: "bitrix24.webhookUrl", group: "bitrix24", label: "Bitrix24 webhook URL", secret: true, placeholder: "https://.../rest/..." },
  { key: "bitrix24.assignedById", group: "bitrix24", label: "ID ответственного менеджера", placeholder: "1" },
  { key: "bitrix24.minLeadScore", group: "bitrix24", label: "Мин. score для CRM", type: "number", placeholder: "0" },
  { key: "telegram.botToken", group: "telegram", label: "Bot token", secret: true },
  { key: "telegram.managerChatId", group: "telegram", label: "Manager chat ID", placeholder: "123456789" },
  { key: "publicBaseUrl", group: "admin", label: "Public base URL", placeholder: "https://example.com" },
  { key: "webhookVerifyToken", group: "admin", label: "Meta verify token", secret: true },
  { key: "requireWebhookSignature", group: "admin", label: "Требовать подпись webhook", type: "bool" }
];

const FIELD_BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));

function getPath(obj, dotted) {
  return dotted.split(".").reduce((acc, k) => (acc == null ? acc : acc[k]), obj);
}

function setPath(obj, dotted, value) {
  const parts = dotted.split(".");
  const last = parts.pop();
  const target = parts.reduce((acc, k) => (acc[k] ??= {}), obj);
  target[last] = value;
}

function coerce(field, value) {
  if (field.type === "bool") return Boolean(value);
  if (field.type === "number") return Number(value) || 0;
  return String(value);
}

function applyOverrides(overrides) {
  for (const [key, value] of Object.entries(overrides || {})) {
    const field = FIELD_BY_KEY.get(key);
    if (field) setPath(config, key, coerce(field, value));
  }
}

async function readStored() {
  try {
    return parseJson(await fs.readFile(settingsFile, "utf8")) || {};
  } catch {
    return {};
  }
}

export async function loadSettings() {
  const stored = await readStored();
  persistedSettings = stored;
  applyOverrides(stored);
  return stored;
}

export function readSettings() {
  return {
    fields: FIELDS.map((f) => {
      const raw = getPath(config, f.key);
      return {
        key: f.key,
        label: f.label,
        group: f.group,
        secret: Boolean(f.secret),
        type: f.type || "text",
        placeholder: f.placeholder || "",
        value: f.secret ? undefined : f.type === "bool" ? Boolean(raw) : raw ?? "",
        isSet: isFieldSet(f, raw)
      };
    }),
    customChannels: sanitizeCustomConnections(persistedSettings.customChannels),
    customCrm: sanitizeCustomConnections(persistedSettings.customCrm)
  };
}

export async function saveSettings(rawBody) {
  const payload = parseJson(rawBody);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    const error = new Error("Settings payload must be a JSON object");
    error.statusCode = 422;
    throw error;
  }

  const stored = await readStored();
  for (const field of FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(payload, field.key)) continue;
    const incoming = payload[field.key];
    if (field.type === "bool") {
      stored[field.key] = Boolean(incoming);
    } else if (field.type === "number") {
      if (incoming === "" || incoming == null) continue;
      stored[field.key] = Number(incoming) || 0;
    } else {
      const str = String(incoming ?? "").trim();
      if (str === "") continue;
      stored[field.key] = str;
    }
  }

  if (Array.isArray(payload.customChannels)) {
    stored.customChannels = normalizeCustomConnections(payload.customChannels, stored.customChannels);
  }
  if (Array.isArray(payload.customCrm)) {
    stored.customCrm = normalizeCustomConnections(payload.customCrm, stored.customCrm);
  }

  persistedSettings = stored;
  applyOverrides(stored);
  await fs.mkdir(path.dirname(settingsFile), { recursive: true });
  await fs.writeFile(settingsFile, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
  return readSettings();
}

function isFieldSet(field, raw) {
  if (field.key === "webhookVerifyToken" && raw === "change_me_verify_token") return false;
  if (field.type === "bool") return Boolean(raw);
  return Boolean(raw);
}

function sanitizeCustomConnections(list) {
  return asArray(list).map((item) => ({
    id: cleanId(item.id),
    name: String(item.name || "").slice(0, 80),
    type: String(item.type || "").slice(0, 40),
    status: normalizeStatus(item.status),
    endpoint: String(item.endpoint || "").slice(0, 500),
    notes: String(item.notes || "").slice(0, 1000),
    secretSet: Boolean(item.secret)
  }));
}

function normalizeCustomConnections(incoming, previous) {
  const previousById = new Map(asArray(previous).map((item) => [cleanId(item.id), item]));
  return asArray(incoming)
    .slice(0, 50)
    .map((item) => {
      const id = cleanId(item.id) || `conn_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const prev = previousById.get(id) || {};
      const secret = String(item.secret || "").trim() || prev.secret || "";
      return {
        id,
        name: String(item.name || "Новое подключение").trim().slice(0, 80),
        type: String(item.type || "custom").trim().slice(0, 40),
        status: normalizeStatus(item.status),
        endpoint: String(item.endpoint || "").trim().slice(0, 500),
        notes: String(item.notes || "").trim().slice(0, 1000),
        ...(secret ? { secret } : {})
      };
    });
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function cleanId(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 64);
}

function normalizeStatus(value) {
  const status = String(value || "").toLowerCase();
  return ["planned", "testing", "connected", "paused"].includes(status) ? status : "planned";
}
