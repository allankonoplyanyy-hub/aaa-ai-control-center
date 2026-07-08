/**
 * Per-company configuration (channels / CRM / OpenAI).
 * Field values are stored in the repo as company_settings (non-secret) and
 * company_secrets (secret, write-only). The panel sees values + isSet flags;
 * the worker resolves the effective runtime config (with decrypted secrets).
 */
import { getRepo } from "../repositories/index.js";

const FIELDS = [
  { key: "openai.apiKey", group: "openai", label: "OpenAI API Key", secret: true },
  { key: "openai.model", group: "openai", label: "Модель", placeholder: "gpt-4o-mini", default: "gpt-4o-mini" },
  { key: "channels.autoSendReplies", group: "behavior", label: "Авто-отправка ответов", type: "bool" },
  { key: "instagram.replyUrl", group: "instagram", label: "Reply URL" },
  { key: "instagram.token", group: "instagram", label: "Provider token", secret: true },
  { key: "metaAppSecret", group: "instagram", label: "Meta App Secret", secret: true },
  // Instagram Native (Meta Graph API). Managed via the dedicated "Instagram Native"
  // card (group "instagram_meta" is intentionally NOT in the generic settings grid).
  { key: "instagram.mode", group: "instagram_meta", label: "Режим Instagram", default: "provider" },
  { key: "instagram.pageId", group: "instagram_meta", label: "Facebook Page ID" },
  { key: "instagram.instagramBusinessAccountId", group: "instagram_meta", label: "Instagram Business Account ID" },
  { key: "instagram.pageAccessToken", group: "instagram_meta", label: "Page Access Token", secret: true },
  { key: "instagram.verifyToken", group: "instagram_meta", label: "Verify Token", secret: true },
  { key: "whatsapp.cloudAccessToken", group: "whatsapp", label: "Cloud access token", secret: true },
  { key: "whatsapp.phoneNumberId", group: "whatsapp", label: "Phone number ID" },
  { key: "whatsapp.replyUrl", group: "whatsapp", label: "Reply URL" },
  { key: "whatsapp.token", group: "whatsapp", label: "Provider token", secret: true },
  { key: "providerWebhookSecret", group: "website", label: "Webhook secret сайта", secret: true },
  { key: "bitrix24.webhookUrl", group: "bitrix24", label: "Bitrix24 webhook URL", secret: true },
  { key: "bitrix24.assignedById", group: "bitrix24", label: "ID ответственного" },
  { key: "bitrix24.minLeadScore", group: "bitrix24", label: "Мин. score для CRM", type: "number", default: 0 },
  { key: "telegram.botToken", group: "telegram", label: "Bot token", secret: true },
  { key: "telegram.managerChatId", group: "telegram", label: "Manager chat ID" },
  { key: "telegram.webhookSecret", group: "telegram", label: "Webhook secret token", secret: true },
  // CEO Panel — what a client company admin can see/edit. Defaults keep channels usable,
  // while platform-owned cost/security surfaces (OpenAI, limits, admin) stay internal.
  { key: "clientAccess.showKnowledge", group: "client_access", label: "Клиент видит AI-контекст", type: "bool", default: true },
  { key: "clientAccess.editKnowledge", group: "client_access", label: "Клиент редактирует AI-контекст", type: "bool", default: true },
  { key: "clientAccess.showChannels", group: "client_access", label: "Клиент видит каналы", type: "bool", default: true },
  { key: "clientAccess.showTelegram", group: "client_access", label: "Клиент видит Telegram", type: "bool", default: true },
  { key: "clientAccess.editTelegram", group: "client_access", label: "Клиент редактирует Telegram", type: "bool", default: true },
  { key: "clientAccess.showInstagram", group: "client_access", label: "Клиент видит Instagram", type: "bool", default: true },
  { key: "clientAccess.editInstagram", group: "client_access", label: "Клиент редактирует Instagram", type: "bool", default: true },
  { key: "clientAccess.showWhatsapp", group: "client_access", label: "Клиент видит WhatsApp", type: "bool", default: true },
  { key: "clientAccess.editWhatsapp", group: "client_access", label: "Клиент редактирует WhatsApp", type: "bool", default: true },
  { key: "clientAccess.showWebsite", group: "client_access", label: "Клиент видит сайт-виджет", type: "bool", default: true },
  { key: "clientAccess.editWebsite", group: "client_access", label: "Клиент редактирует сайт-виджет", type: "bool", default: true },
  { key: "clientAccess.showCrm", group: "client_access", label: "Клиент видит CRM", type: "bool", default: true },
  { key: "clientAccess.editCrm", group: "client_access", label: "Клиент редактирует CRM", type: "bool", default: true },
  { key: "clientAccess.showLeads", group: "client_access", label: "Клиент видит лиды", type: "bool", default: true },
  { key: "clientAccess.showOpenAi", group: "client_access", label: "Клиент видит OpenAI", type: "bool", default: false },
  { key: "clientAccess.editOpenAi", group: "client_access", label: "Клиент редактирует OpenAI", type: "bool", default: false },
  { key: "clientAccess.editBehavior", group: "client_access", label: "Клиент меняет автоответы", type: "bool", default: false },  // Phase 4 — per-company limit overrides (0/empty = use the plan default).
  // Group "limits" is intentionally not in the panel's settings grid; managed via API.
  { key: "limits.dailyAiMessages", group: "limits", label: "AI-сообщений в день", type: "number", default: 0 },
  { key: "limits.monthlyAiMessages", group: "limits", label: "AI-сообщений в месяц", type: "number", default: 0 },
  { key: "limits.maxQueuedJobs", group: "limits", label: "Максимум задач в очереди", type: "number", default: 0 },
  { key: "limits.widgetPerMinute", group: "limits", label: "Widget сообщений/мин", type: "number", default: 0 },
  { key: "limits.inboundPerMinute", group: "limits", label: "Inbound сообщений/мин", type: "number", default: 0 },
  { key: "limits.outboundPerMinute", group: "limits", label: "Outbound отправок/мин", type: "number", default: 0 }
];

const BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));

export const CLIENT_ACCESS_DEFAULTS = Object.freeze(Object.fromEntries(
  FIELDS.filter((f) => f.group === "client_access").map((f) => [f.key.replace("clientAccess.", ""), Boolean(f.default)])
));

const CLIENT_EDIT_KEYS = Object.freeze({
  editKnowledge: [],
  editOpenAi: ["openai.apiKey", "openai.model"],
  editBehavior: ["channels.autoSendReplies"],
  editTelegram: ["telegram.botToken", "telegram.managerChatId", "telegram.webhookSecret"],
  editInstagram: ["instagram.replyUrl", "instagram.token", "metaAppSecret", "instagram.mode", "instagram.pageId", "instagram.instagramBusinessAccountId", "instagram.pageAccessToken", "instagram.verifyToken"],
  editWhatsapp: ["whatsapp.cloudAccessToken", "whatsapp.phoneNumberId", "whatsapp.replyUrl", "whatsapp.token", "metaAppSecret"],
  editWebsite: ["providerWebhookSecret"],
  editCrm: ["bitrix24.webhookUrl", "bitrix24.assignedById", "bitrix24.minLeadScore", "telegram.managerChatId"]
});

function policyAllows(policy, key) {
  return policy?.[key] !== false;
}

export async function readClientAccessPolicy(companyId) {
  const cfg = await readCompanyConfig(companyId);
  const policy = { ...CLIENT_ACCESS_DEFAULTS };
  for (const field of cfg.fields || []) {
    if (!field.key.startsWith("clientAccess.")) continue;
    policy[field.key.replace("clientAccess.", "")] = Boolean(field.value);
  }
  return policy;
}

export function deniedClientConfigKeys(payload, policy = CLIENT_ACCESS_DEFAULTS) {
  const allowed = new Set();
  for (const [flag, keys] of Object.entries(CLIENT_EDIT_KEYS)) {
    if (policyAllows(policy, flag)) keys.forEach((key) => allowed.add(key));
  }
  return Object.keys(payload || {}).filter((key) => key.startsWith("clientAccess.") || key.startsWith("limits.") || !allowed.has(key));
}

function coerce(field, value) {
  if (field.type === "bool") return Boolean(value);
  if (field.type === "number") return Number(value) || 0;
  return String(value);
}

/** Client-safe view: values for non-secret fields, isSet flags for secrets. */
export async function readCompanyConfig(companyId, { includeClientAccessFields = true } = {}) {
  const repo = getRepo();
  const settings = await repo.listSettings(companyId);
  const byKey = new Map(settings.map((s) => [s.key, s]));
  const fields = await Promise.all(
    FIELDS.map(async (f) => {
      const row = byKey.get(f.key);
      let value;
      let isSet = false;
      if (f.secret) {
        isSet = row ? row.secretIsSet : await repo.hasSecret(companyId, f.key);
      } else {
        value = row && row.valueJson != null ? row.valueJson : f.default ?? (f.type === "bool" ? false : "");
        isSet = f.type === "bool" ? Boolean(value) : Boolean(value);
      }
      return { key: f.key, label: f.label, group: f.group, secret: Boolean(f.secret), type: f.type || "text", placeholder: f.placeholder || "", value: f.secret ? undefined : value, isSet };
    })
  );
  const accessPolicy = { ...CLIENT_ACCESS_DEFAULTS };
  for (const field of fields) {
    if (field.key.startsWith("clientAccess.")) accessPolicy[field.key.replace("clientAccess.", "")] = Boolean(field.value);
  }
  const visibleFields = includeClientAccessFields ? fields : fields.filter((f) => f.group !== "client_access");
  return { fields: visibleFields, accessPolicy };
}

/** Save a flat { "dotted.key": value } payload. Empty strings = leave unchanged. */
export async function saveCompanyConfig(companyId, payload) {
  const repo = getRepo();
  for (const field of FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(payload, field.key)) continue;
    const incoming = payload[field.key];
    if (field.type === "bool") {
      await repo.setSetting(companyId, field.key, Boolean(incoming));
    } else if (field.type === "number") {
      if (incoming === "" || incoming == null) continue;
      await repo.setSetting(companyId, field.key, Number(incoming) || 0);
    } else if (field.secret) {
      const str = String(incoming ?? "").trim();
      if (str === "") continue;
      await repo.setSecret(companyId, field.key, str);
    } else {
      const str = String(incoming ?? "").trim();
      if (str === "") continue;
      await repo.setSetting(companyId, field.key, str);
    }
  }
  // Invalidate the worker's per-company runtime cache so the next message uses
  // the new settings immediately. Dynamic import avoids a static import cycle
  // (companyRuntimeCache imports resolveCompanyRuntime from this module).
  const { invalidateCompanyCache } = await import("./companyRuntimeCache.js");
  invalidateCompanyCache(companyId);
  return readCompanyConfig(companyId);
}

/** Effective runtime config for the worker (includes decrypted secrets). Server-side only. */
export async function resolveCompanyRuntime(companyId) {
  const repo = getRepo();
  const out = {};
  for (const field of FIELDS) {
    if (field.secret) {
      out[field.key] = await repo.getSecretValue(companyId, field.key);
    } else {
      const v = await repo.getSetting(companyId, field.key);
      out[field.key] = v != null ? v : field.default ?? (field.type === "bool" ? false : "");
    }
  }
  return out;
}

/**
 * Single source of truth for channel/CRM/OpenAI readiness, derived from the set
 * of CONFIGURED field keys (a key is configured if it has a secret or a truthy
 * value). Used by both the per-company path and the batched all-company snapshot.
 */
export function readinessFromSetKeys(setKeys) {
  const has = (k) => setKeys.includes(k);
  const channels = has("instagram.replyUrl") || has("instagram.pageAccessToken") || has("metaAppSecret") || has("whatsapp.cloudAccessToken") || has("whatsapp.replyUrl") || has("providerWebhookSecret") || has("telegram.botToken");
  const crm = has("bitrix24.webhookUrl") || (has("telegram.botToken") && has("telegram.managerChatId"));
  return {
    openai: has("openai.apiKey"),
    channels,
    crm,
    autoSend: has("channels.autoSendReplies"),
    liveSecretsOk: !channels || has("metaAppSecret") || has("instagram.pageAccessToken") || has("providerWebhookSecret") || has("whatsapp.cloudAccessToken") || has("telegram.webhookSecret")
  };
}

/** Keys that count as "configured" from a resolved runtime (truthy value). */
export function setKeysFromRuntime(runtime) {
  return Object.keys(runtime || {}).filter((k) => {
    const v = runtime[k];
    return v !== null && v !== undefined && v !== "" && v !== false && v !== 0;
  });
}

/** Readiness booleans for a company (used by dashboard/readiness). */
export async function companyReadiness(companyId) {
  const rt = await resolveCompanyRuntime(companyId);
  return readinessFromSetKeys(setKeysFromRuntime(rt));
}

export { FIELDS as COMPANY_CONFIG_FIELDS };



