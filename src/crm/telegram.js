import { config } from "../config.js";
import { saveEvent } from "../storage/json-store.js";
import { fetchWithTimeout } from "../utils/retry.js";

/**
 * Notifies the sales manager in Telegram about a new lead.
 * Single attempt: returns a result when Telegram is not configured, throws on a
 * real failure so the queue can retry and dead-letter. Sent as plain text (no
 * parse_mode) so user-supplied content cannot break formatting or inject markup.
 */
export async function notifyManagerIfConfigured(lead) {
  const { botToken, managerChatId } = config.telegram;
  if (!botToken || !managerChatId) {
    await saveEvent("telegram.skipped", { reason: "Telegram config is empty", leadId: lead.id });
    return { sent: false, reason: "Telegram config is empty" };
  }

  const text = [
    `🔔 Новая AI-заявка (${lead.grade || "?"}, score ${lead.leadScore})`,
    "",
    `Канал: ${lead.channel}`,
    `Имя: ${lead.name || lead.userName || "-"}`,
    `Телефон: ${lead.phone || "-"}`,
    `Ниша: ${lead.businessNiche || "-"}`,
    `Интерес: ${lead.interest || "-"}`,
    `Бюджет: ${lead.budget || "-"}`,
    "",
    `Комментарий: ${lead.comment || "-"}`,
    "",
    `Резюме: ${lead.managerSummary || "-"}`,
    `Действие: ${lead.nextBestAction || "-"}`
  ].join("\n");

  const response = await fetchWithTimeout(
    `https://api.telegram.org/bot${botToken}/sendMessage`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: managerChatId, text, disable_web_page_preview: true })
    },
    config.queue.timeoutMs
  );

  if (!response.ok) {
    await saveEvent("telegram.failed", { leadId: lead.id, status: response.status });
    throw Object.assign(new Error(`Telegram responded ${response.status}`), { statusCode: response.status });
  }

  await saveEvent("telegram.sent", { leadId: lead.id, status: response.status });
  return { sent: true, status: response.status };
}
