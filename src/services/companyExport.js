/**
 * Company data export (Phase 7) — everything a client owns, NOTHING secret.
 *
 * Included: company metadata, leads, conversations, messages, events, knowledge,
 * assistants, usage (monthly + today), settings as { key, value|isSet } where
 * secret fields carry ONLY the isSet flag.
 * Excluded by construction: secret values (never read from the secrets store),
 * password hashes (users are not part of a company export at all), tokens,
 * Authorization material.
 *
 * Bounded: list sizes are capped so one export cannot OOM the process.
 */
import { getRepo } from "../repositories/index.js";
import { readCompanyConfig } from "./companyConfig.js";

const CAPS = { leads: 5000, conversations: 2000, messages: 10000, events: 2000 };

export async function buildCompanyExport(companyId, repo = getRepo()) {
  const company = await repo.getCompanyById(companyId);
  if (!company) return null;

  const [config, leads, conversations, events, knowledge, assistants, usage, daily] = await Promise.all([
    readCompanyConfig(companyId), // client-safe view: secrets -> isSet flags only
    repo.listLeads(companyId, CAPS.leads, 0),
    repo.listConversations(companyId, CAPS.conversations, 0),
    repo.listEvents(companyId, CAPS.events, 0),
    repo.listKnowledge(companyId),
    repo.listAssistants(companyId),
    repo.getUsage(companyId),
    repo.getDailyUsage(companyId)
  ]);

  // Messages per conversation (bounded overall).
  const messages = [];
  let budget = CAPS.messages;
  for (const conv of conversations) {
    if (budget <= 0) break;
    const rows = await repo.listMessages(companyId, conv.id, Math.min(500, budget));
    budget -= rows.length;
    for (const m of rows) {
      messages.push({
        conversationId: conv.id,
        channel: m.channel,
        direction: m.direction,
        role: m.role,
        text: m.text,
        createdAt: m.createdAt || m.created_at || null
      });
    }
  }

  // Settings: non-secret values + isSet flags. Secret VALUES are never present in
  // `config.fields` by design (readCompanyConfig strips them at the source).
  const settings = (config.fields || []).map((f) => ({
    key: f.key,
    group: f.group,
    secret: f.secret,
    ...(f.secret ? { isSet: f.isSet } : { value: f.value })
  }));

  return {
    exportVersion: 1,
    generatedAt: new Date().toISOString(),
    company: {
      id: company.id,
      name: company.name,
      slug: company.slug,
      status: company.status,
      plan: company.plan,
      defaultLanguage: company.defaultLanguage || company.default_language,
      timezone: company.timezone,
      monthlyMessageLimit: company.monthlyMessageLimit ?? company.monthly_message_limit,
      createdAt: company.createdAt || company.created_at
    },
    counts: {
      leads: leads.length,
      conversations: conversations.length,
      messages: messages.length,
      events: events.length,
      knowledge: knowledge.length,
      assistants: assistants.length
    },
    leads,
    conversations,
    messages,
    events,
    knowledge: knowledge.map((d) => ({ key: d.key, type: d.type, title: d.title, content: d.content })),
    assistants,
    usage: { month: usage || null, today: daily || null },
    settings
  };
}
