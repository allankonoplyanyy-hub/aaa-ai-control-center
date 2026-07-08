import { config } from "../config.js";
import { saveEvent } from "../storage/json-store.js";
import { fetchWithTimeout } from "../utils/retry.js";

/**
 * Creates a Bitrix24 lead via inbound webhook (crm.lead.add).
 *
 * Performs a SINGLE attempt: it returns a result for terminal non-error cases
 * (not configured / score below threshold) and THROWS on a real network/HTTP
 * failure. Retries and dead-lettering are owned by the queue that calls this,
 * so retry logic lives in exactly one place.
 */
export async function createBitrix24LeadIfConfigured(lead) {
  if (!config.bitrix24.webhookUrl) {
    await saveEvent("crm.bitrix24.skipped", { reason: "BITRIX24_WEBHOOK_URL is empty", leadId: lead.id });
    return { created: false, reason: "BITRIX24_WEBHOOK_URL is empty" };
  }

  if ((lead.leadScore || 0) < config.bitrix24.minLeadScore) {
    await saveEvent("crm.bitrix24.skipped_low_score", {
      reason: `score ${lead.leadScore} < BITRIX24_MIN_LEAD_SCORE ${config.bitrix24.minLeadScore}`,
      leadId: lead.id
    });
    return { created: false, reason: "lead score below threshold" };
  }

  const url = `${config.bitrix24.webhookUrl.replace(/\/$/, "")}/crm.lead.add.json`;
  const body = {
    fields: {
      TITLE: `AI-заявка [${lead.grade || "?"}/${lead.leadScore}]: ${lead.interest || lead.businessNiche || lead.channel}`,
      NAME: lead.name || lead.userName || "Клиент",
      PHONE: lead.phone ? [{ VALUE: lead.phone, VALUE_TYPE: "WORK" }] : [],
      COMMENTS: buildComments(lead),
      SOURCE_ID: "WEB",
      SOURCE_DESCRIPTION: `AAA AI Backend / ${lead.channel}`,
      ...(config.bitrix24.assignedById ? { ASSIGNED_BY_ID: config.bitrix24.assignedById } : {})
    },
    params: { REGISTER_SONET_EVENT: "Y" }
  };

  const response = await fetchWithTimeout(
    url,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    config.queue.timeoutMs
  );
  const text = await response.text();

  if (!response.ok) {
    await saveEvent("crm.bitrix24.failed", { leadId: lead.id, status: response.status, response: safeText(text) });
    throw Object.assign(new Error(`Bitrix24 responded ${response.status}`), { statusCode: response.status });
  }

  const result = { created: true, status: response.status, response: safeText(text) };
  await saveEvent("crm.bitrix24.created", { leadId: lead.id, status: result.status });
  return result;
}

function buildComments(lead) {
  return [
    `Канал: ${lead.channel}`,
    `Источник: ${lead.source}`,
    `Ниша: ${lead.businessNiche || "-"}`,
    `Интерес: ${lead.interest || "-"}`,
    `Бюджет: ${lead.budget || "-"}`,
    `Lead score: ${lead.leadScore} (${lead.grade || "-"})`,
    `Сигналы: ${(lead.scoreSignals || []).map((s) => s.signal).join(", ") || "-"}`,
    `Комментарий: ${lead.comment || "-"}`,
    `Резюме AI: ${lead.managerSummary || "-"}`
  ].join("\n");
}

function safeText(value) {
  return String(value || "")
    .replace(/\/rest\/\d+\/[A-Za-z0-9]+/g, "/rest/[REDACTED]")
    .slice(0, 600);
}
