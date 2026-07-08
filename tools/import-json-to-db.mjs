/**
 * Import legacy single-tenant JSON files into the default company.
 *   npm run import:json   (memory by default; set STORAGE_MODE=postgres for a real DB)
 *
 * Imports leads, conversations and events. Per-company channel/CRM secrets are
 * intentionally NOT bulk-imported — re-enter them per company in the panel so
 * they are stored encrypted under the right tenant.
 */
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { initRepo, getRepo } from "../src/repositories/index.js";
import { seedDefaultCompany } from "../src/services/seed.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = async (rel, fb) => {
  try {
    return JSON.parse(await fs.readFile(path.join(root, rel), "utf8"));
  } catch {
    return fb;
  }
};

await initRepo();
const company = await seedDefaultCompany();
const repo = getRepo();

let leads = 0;
for (const l of await readJson("data/leads.json", [])) {
  await repo.saveLead(company.id, {
    channel: l.channel || null,
    name: l.name || l.userName || "",
    phone: l.phone || "",
    interest: l.interest || l.businessNiche || "",
    leadScore: l.score ?? l.leadScore ?? 0,
    leadStatus: l.grade || l.leadStatus || "new"
  });
  leads += 1;
}

let conversations = 0;
let messages = 0;
for (const c of await readJson("data/conversations.json", [])) {
  const conv = await repo.upsertConversation(company.id, {
    channel: c.channel || "generic",
    externalUserId: String(c.userId || c.externalUserId || "imported"),
    userName: c.userName || ""
  });
  for (const m of c.messages || []) {
    await repo.addMessage(company.id, {
      conversationId: conv.id,
      channel: c.channel || "generic",
      direction: m.role === "assistant" ? "outbound" : "inbound",
      role: m.role || "user",
      text: m.text || "",
      externalMessageId: m.messageId || null
    });
    messages += 1;
  }
  conversations += 1;
}

let events = 0;
for (const e of await readJson("data/events.json", [])) {
  await repo.saveEvent(company.id, e.type || "imported", "info", e.payload || {});
  events += 1;
}

console.log(`✓ Imported into "${company.slug}": ${leads} leads, ${conversations} conversations, ${messages} messages, ${events} events.`);
console.log("Note: channel/CRM secrets are not bulk-imported — set them per company in the panel.");
process.exit(0);
