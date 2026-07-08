import fs from "fs/promises";
import path from "path";
import { config } from "../config.js";

const dataDir = path.resolve(config.storage.dir);
const files = {
  conversations: path.join(dataDir, "conversations.json"),
  leads: path.join(dataDir, "leads.json"),
  events: path.join(dataDir, "events.json"),
  dedup: path.join(dataDir, "dedup.json"),
  deadLetter: path.join(dataDir, "dead-letter.json")
};

/**
 * Per-file async mutex. The JSON store does read-modify-write on every call, which
 * is racy under concurrent requests (lost updates). Serializing writes per file
 * makes the store safe for a single-process deployment.
 */
const locks = new Map();

function withLock(file, fn) {
  const prev = locks.get(file) || Promise.resolve();
  const next = prev.then(fn, fn);
  // Keep the chain alive but swallow errors so one failure does not poison the lock.
  locks.set(
    file,
    next.then(
      () => {},
      () => {}
    )
  );
  return next;
}

export async function initStore() {
  await fs.mkdir(dataDir, { recursive: true });
  await Promise.all(
    [files.conversations, files.leads, files.events, files.deadLetter].map((file) => ensureArrayFile(file))
  );
  await ensureObjectFile(files.dedup);
}

async function ensureArrayFile(file) {
  try {
    await fs.access(file);
  } catch {
    await fs.writeFile(file, "[]\n", "utf8");
  }
}

async function ensureObjectFile(file) {
  try {
    await fs.access(file);
  } catch {
    await fs.writeFile(file, "{}\n", "utf8");
  }
}

// ---------------------------------------------------------------------------
// Deduplication (by provider message_id)
// ---------------------------------------------------------------------------

/** Returns true and records the id if unseen; returns false if already processed. */
export async function claimMessageId(messageId) {
  if (!config.dedup.enabled || !messageId) return true;
  return withLock(files.dedup, async () => {
    const seen = await readObject(files.dedup);
    const now = Date.now();
    pruneDedup(seen, now);
    if (seen[messageId]) return false;
    seen[messageId] = now;
    await writeJson(files.dedup, seen);
    return true;
  });
}

function pruneDedup(seen, now) {
  const ttl = config.dedup.ttlMs;
  for (const [id, ts] of Object.entries(seen)) {
    if (now - ts > ttl) delete seen[id];
  }
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

export async function saveInboundMessage(message) {
  return withLock(files.conversations, async () => {
    const conversations = await readArray(files.conversations);
    const key = conversationKey(message);
    let conversation = conversations.find((item) => item.key === key);

    if (!conversation) {
      conversation = {
        key,
        channel: message.channel,
        userId: message.userId,
        userName: message.userName || "",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messages: []
      };
      conversations.push(conversation);
    }

    conversation.updatedAt = new Date().toISOString();
    conversation.userName = message.userName || conversation.userName;
    conversation.messages.push({
      role: "user",
      text: message.text,
      messageId: message.messageId,
      createdAt: message.createdAt || new Date().toISOString(),
      raw: message.raw || {}
    });

    await writeJson(files.conversations, conversations);
    // Return a shallow copy so callers cannot mutate the persisted object.
    return { ...conversation, messages: [...conversation.messages] };
  });
}

export async function saveAssistantReply(message, reply, aiResult) {
  return withLock(files.conversations, async () => {
    const conversations = await readArray(files.conversations);
    const key = conversationKey(message);
    const conversation = conversations.find((item) => item.key === key);
    if (!conversation) return;

    conversation.updatedAt = new Date().toISOString();
    conversation.messages.push({
      role: "assistant",
      text: reply,
      createdAt: new Date().toISOString(),
      ai: aiResult
    });
    await writeJson(files.conversations, conversations);
  });
}

// ---------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------

export async function saveLead(lead) {
  return withLock(files.leads, async () => {
    const leads = await readArray(files.leads);
    leads.push(lead);
    await writeJson(files.leads, leads);
    return lead;
  });
}

// ---------------------------------------------------------------------------
// Events + dead-letter
// ---------------------------------------------------------------------------

let eventCounter = 0;

export async function saveEvent(type, payload) {
  return withLock(files.events, async () => {
    const events = await readArray(files.events);
    events.push({
      id: `event_${Date.now()}_${++eventCounter}`,
      type,
      payload,
      createdAt: new Date().toISOString()
    });
    // Cap the log so the file does not grow unbounded (keep the newest N).
    const max = config.storage.maxEvents;
    const trimmed = events.length > max ? events.slice(events.length - max) : events;
    await writeJson(files.events, trimmed);
  });
}

export async function saveDeadLetter(entry) {
  return withLock(files.deadLetter, async () => {
    const items = await readArray(files.deadLetter);
    items.push({ id: `dl_${Date.now()}_${++eventCounter}`, ...entry, createdAt: new Date().toISOString() });
    await writeJson(files.deadLetter, items);
  });
}

// ---------------------------------------------------------------------------
// Read APIs
// ---------------------------------------------------------------------------

export async function listConversations() {
  return readArray(files.conversations);
}

export async function listLeads() {
  return readArray(files.leads);
}

export async function listEvents(limit = 200) {
  const events = await readArray(files.events);
  return events.slice(-limit);
}

export async function storageStats() {
  const [conversations, leads, events, deadLetter] = await Promise.all([
    readArray(files.conversations),
    readArray(files.leads),
    readArray(files.events),
    readArray(files.deadLetter)
  ]);
  return {
    conversations: conversations.length,
    leads: leads.length,
    events: events.length,
    deadLetter: deadLetter.length
  };
}

function conversationKey(message) {
  return `${message.channel}:${message.userId}`;
}

async function readArray(file) {
  try {
    const content = await fs.readFile(file, "utf8");
    const parsed = JSON.parse(content || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function readObject(file) {
  try {
    const content = await fs.readFile(file, "utf8");
    const parsed = JSON.parse(content || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Atomic-ish write: write to a temp file then rename to avoid partial/corrupt files. */
async function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await fs.rename(tmp, file);
}
