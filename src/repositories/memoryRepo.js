/**
 * In-memory multi-tenant repository.
 * Implements the repository contract used by the server, worker, queue and tools.
 * Default driver for dev/test (no external services). The Postgres driver
 * (postgresRepo.js) implements the same surface for production.
 *
 * Every entity is keyed by company_id; cross-company reads are impossible through
 * this API (all list/get methods require a companyId, except system events/audit).
 */
import crypto from "crypto";

const uuid = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

export function createMemoryRepo() {
  const db = {
    companies: [],
    users: [],
    access: [], // { id, userId, companyId, role }
    settings: new Map(), // companyId -> Map(key -> { valueJson, secretIsSet })
    secrets: new Map(), // companyId -> Map(key -> value)   (server-side only)
    knowledge: new Map(), // companyId -> Map(key -> doc)
    assistants: new Map(), // companyId -> Map(key -> assistant)
    conversations: [],
    messages: [],
    leads: [],
    events: [],
    audit: [],
    usage: [], // { companyId, periodStart, ... }
    usageDaily: [], // { companyId, day: "YYYY-MM-DD", aiMessages, messagesIn, widgetMessages }
    jobs: [],
    authTokens: [] // { id, userId, type, tokenHash, expiresAt, usedAt, createdAt }
  };

  const map = (m, id) => {
    if (!m.has(id)) m.set(id, new Map());
    return m.get(id);
  };

  return {
    driver: "memory",
    async init() {},
    async ping() {
      return true;
    },

    // ---- Companies ----
    async createCompany(input) {
      const company = {
        id: uuid(),
        name: input.name,
        slug: input.slug,
        status: input.status || "active",
        defaultLanguage: input.defaultLanguage || "ru",
        timezone: input.timezone || "Asia/Almaty",
        plan: input.plan || "start",
        monthlyMessageLimit: input.monthlyMessageLimit ?? 10000,
        createdAt: nowIso(),
        updatedAt: nowIso()
      };
      if (db.companies.some((c) => c.slug === company.slug)) {
        const err = new Error(`Company slug already exists: ${company.slug}`);
        err.statusCode = 409;
        throw err;
      }
      db.companies.push(company);
      return clone(company);
    },
    async listCompanies() {
      return clone(db.companies);
    },
    async getCompanyById(id) {
      return clone(db.companies.find((c) => c.id === id) || null);
    },
    async getCompanyBySlug(slug) {
      return clone(db.companies.find((c) => c.slug === slug) || null);
    },
    async updateCompany(id, patch) {
      const c = db.companies.find((x) => x.id === id);
      if (!c) return null;
      Object.assign(c, patch, { updatedAt: nowIso() });
      return clone(c);
    },
    /** Hard-delete a company and ALL of its tenant-scoped data (cascade). */
    async deleteCompany(id) {
      const idx = db.companies.findIndex((c) => c.id === id);
      if (idx < 0) return false;
      db.companies.splice(idx, 1);
      db.settings.delete(id);
      db.secrets.delete(id);
      db.knowledge.delete(id);
      db.assistants.delete(id);
      const byCompany = (arr) => {
        for (let i = arr.length - 1; i >= 0; i--) if (arr[i].companyId === id) arr.splice(i, 1);
      };
      byCompany(db.access);
      byCompany(db.conversations);
      byCompany(db.messages);
      byCompany(db.leads);
      byCompany(db.events);
      byCompany(db.audit);
      byCompany(db.usage);
      byCompany(db.jobs);
      return true;
    },

    // ---- Users + access ----
    async createUser(input) {
      const user = {
        id: uuid(),
        email: String(input.email).toLowerCase(),
        passwordHash: input.passwordHash || null,
        externalAuthId: input.externalAuthId || null,
        role: input.role || "operator",
        status: input.status || "active",
        tokenVersion: 0,
        emailVerified: input.emailVerified ?? false,
        totpSecret: null,
        totpEnabled: false,
        lastLoginAt: null,
        createdAt: nowIso(),
        updatedAt: nowIso()
      };
      if (db.users.some((u) => u.email === user.email)) {
        const err = new Error("Email already exists");
        err.statusCode = 409;
        throw err;
      }
      db.users.push(user);
      return clone(user);
    },
    async getUserByEmail(email) {
      return clone(db.users.find((u) => u.email === String(email).toLowerCase()) || null);
    },
    async getUserById(id) {
      return clone(db.users.find((u) => u.id === id) || null);
    },
    /** Safe list (no password hashes) for the admin Users screen. */
    async listUsers({ limit = 100, offset = 0 } = {}) {
      return db.users.slice(offset, offset + limit).map((u) => ({
        id: u.id, email: u.email, role: u.role, status: u.status, emailVerified: !!u.emailVerified, totpEnabled: !!u.totpEnabled, lastLoginAt: u.lastLoginAt || null, createdAt: u.createdAt
      }));
    },
    async setEmailVerified(id, value = true) {
      const u = db.users.find((x) => x.id === id);
      if (!u) return null;
      u.emailVerified = !!value; u.updatedAt = nowIso();
      return clone({ id: u.id, emailVerified: u.emailVerified });
    },
    // ---- Single-use, hashed, expiring auth tokens (verify email / password reset) ----
    async createAuthToken({ userId, type, tokenHash, expiresAt }) {
      const t = { id: uuid(), userId, type, tokenHash, expiresAt: new Date(expiresAt).toISOString(), usedAt: null, createdAt: nowIso() };
      db.authTokens.push(t);
      return clone(t);
    },
    /** Marks a matching, unused, unexpired token as used and returns it; else null. */
    async consumeAuthToken(type, tokenHash) {
      const t = db.authTokens.find((x) => x.type === type && x.tokenHash === tokenHash && !x.usedAt);
      if (!t) return null;
      if (new Date(t.expiresAt).getTime() < Date.now()) return null;
      t.usedAt = nowIso();
      return clone(t);
    },
    /** Invalidate all outstanding tokens of a type for a user (e.g. before issuing a new one). */
    async invalidateAuthTokens(userId, type) {
      let n = 0;
      for (const t of db.authTokens) if (t.userId === userId && t.type === type && !t.usedAt) { t.usedAt = nowIso(); n++; }
      return n;
    },
    async setUserRole(id, role) {
      const u = db.users.find((x) => x.id === id);
      if (!u) return null;
      u.role = role; u.updatedAt = nowIso();
      return clone({ id: u.id, email: u.email, role: u.role, status: u.status });
    },
    async setUserStatus(id, status) {
      const u = db.users.find((x) => x.id === id);
      if (!u) return null;
      u.status = status; u.updatedAt = nowIso();
      return clone({ id: u.id, email: u.email, role: u.role, status: u.status });
    },
    /** Set a new password hash and invalidate existing tokens (token_version++). */
    async setUserPassword(id, passwordHash) {
      const u = db.users.find((x) => x.id === id);
      if (!u) return false;
      u.passwordHash = passwordHash; u.tokenVersion = (u.tokenVersion || 0) + 1; u.updatedAt = nowIso();
      return true;
    },
    async bumpTokenVersion(id) {
      const u = db.users.find((x) => x.id === id);
      if (!u) return false;
      u.tokenVersion = (u.tokenVersion || 0) + 1; u.updatedAt = nowIso();
      return true;
    },
    async recordLogin(id) {
      const u = db.users.find((x) => x.id === id);
      if (u) u.lastLoginAt = nowIso();
    },
    async grantAccess(userId, companyId, role = "operator") {
      let row = db.access.find((a) => a.userId === userId && a.companyId === companyId);
      if (row) row.role = role;
      else {
        row = { id: uuid(), userId, companyId, role, createdAt: nowIso() };
        db.access.push(row);
      }
      return clone(row);
    },
    async revokeAccess(userId, companyId) {
      const i = db.access.findIndex((a) => a.userId === userId && a.companyId === companyId);
      if (i < 0) return false;
      db.access.splice(i, 1);
      return true;
    },
    async getAccess(userId, companyId) {
      return clone(db.access.find((a) => a.userId === userId && a.companyId === companyId) || null);
    },
    async listAccessForUser(userId) {
      return clone(db.access.filter((a) => a.userId === userId));
    },
    async listAccessForCompany(companyId) {
      return clone(db.access.filter((a) => a.companyId === companyId));
    },

    // ---- Settings + secrets ----
    async setSetting(companyId, key, valueJson, secretIsSet = false) {
      map(db.settings, companyId).set(key, { valueJson, secretIsSet, updatedAt: nowIso() });
    },
    async getSetting(companyId, key) {
      return clone(map(db.settings, companyId).get(key)?.valueJson);
    },
    async listSettings(companyId) {
      return [...map(db.settings, companyId).entries()].map(([key, v]) => ({
        key,
        valueJson: clone(v.valueJson),
        secretIsSet: v.secretIsSet
      }));
    },
    async setSecret(companyId, key, value) {
      map(db.secrets, companyId).set(key, value);
      // mirror an isSet flag into settings so listings can report it
      map(db.settings, companyId).set(key, { valueJson: null, secretIsSet: true, updatedAt: nowIso() });
    },
    async getSecretValue(companyId, key) {
      return map(db.secrets, companyId).get(key) ?? "";
    },
    async hasSecret(companyId, key) {
      return map(db.secrets, companyId).has(key);
    },

    // ---- Knowledge + assistants ----
    async upsertKnowledge(companyId, doc) {
      const m = map(db.knowledge, companyId);
      const existing = m.get(doc.key);
      const row = {
        id: existing?.id || uuid(),
        companyId,
        type: doc.type,
        key: doc.key,
        title: doc.title || "",
        content: doc.content || "",
        metadata: doc.metadata || {},
        createdAt: existing?.createdAt || nowIso(),
        updatedAt: nowIso()
      };
      m.set(doc.key, row);
      return clone(row);
    },
    async getKnowledge(companyId, key) {
      return clone(map(db.knowledge, companyId).get(key) || null);
    },
    async listKnowledge(companyId) {
      return clone([...map(db.knowledge, companyId).values()]);
    },
    async upsertAssistant(companyId, a) {
      const m = map(db.assistants, companyId);
      const existing = m.get(a.key);
      const row = {
        id: existing?.id || uuid(),
        companyId,
        key: a.key,
        title: a.title,
        description: a.description || "",
        keywords: a.keywords || [],
        pains: a.pains || [],
        valueProps: a.valueProps || [],
        qualifyingQuestions: a.qualifyingQuestions || [],
        status: a.status || "active",
        createdAt: existing?.createdAt || nowIso(),
        updatedAt: nowIso()
      };
      m.set(a.key, row);
      return clone(row);
    },
    async listAssistants(companyId) {
      return clone([...map(db.assistants, companyId).values()]);
    },
    async deleteAssistant(companyId, key) {
      return map(db.assistants, companyId).delete(key);
    },

    // ---- Conversations + messages (idempotent inbound) ----
    async upsertConversation(companyId, { channel, externalUserId, userName }) {
      let conv = db.conversations.find(
        (c) => c.companyId === companyId && c.channel === channel && c.externalUserId === externalUserId
      );
      if (!conv) {
        conv = {
          id: uuid(),
          companyId,
          channel,
          externalUserId,
          userName: userName || "",
          status: "open",
          lastMessageAt: nowIso(),
          createdAt: nowIso(),
          updatedAt: nowIso()
        };
        db.conversations.push(conv);
      } else {
        conv.userName = userName || conv.userName;
        conv.lastMessageAt = nowIso();
        conv.updatedAt = nowIso();
      }
      return clone(conv);
    },
    /**
     * Idempotent inbound: returns { fresh:false } if (company, channel, externalMessageId)
     * was already stored; otherwise inserts the inbound message and returns { fresh:true }.
     */
    async claimInboundMessage(companyId, { conversationId, channel, externalMessageId, text, raw }) {
      if (externalMessageId) {
        const dup = db.messages.find(
          (m) =>
            m.companyId === companyId &&
            m.channel === channel &&
            m.externalMessageId === externalMessageId
        );
        if (dup) return { fresh: false, message: clone(dup) };
      }
      const message = {
        id: uuid(),
        companyId,
        conversationId,
        channel,
        externalMessageId: externalMessageId || null,
        direction: "inbound",
        role: "user",
        text: text || "",
        raw: raw || {},
        createdAt: nowIso()
      };
      db.messages.push(message);
      return { fresh: true, message: clone(message) };
    },
    async addMessage(companyId, m) {
      const message = {
        id: uuid(),
        companyId,
        conversationId: m.conversationId,
        channel: m.channel,
        externalMessageId: m.externalMessageId || null,
        direction: m.direction,
        role: m.role,
        text: m.text || "",
        raw: m.raw || {},
        createdAt: nowIso()
      };
      db.messages.push(message);
      return clone(message);
    },
    async listMessages(companyId, conversationId, limit = 50) {
      return clone(
        db.messages
          .filter((m) => m.companyId === companyId && m.conversationId === conversationId)
          .slice(-limit)
      );
    },
    async listConversations(companyId, limit = 100, offset = 0) {
      const rows = db.conversations.filter((c) => c.companyId === companyId).reverse();
      return clone(rows.slice(offset, offset + limit));
    },

    // ---- Leads ----
    async saveLead(companyId, lead) {
      const row = { id: uuid(), companyId, ...lead, createdAt: nowIso(), updatedAt: nowIso() };
      db.leads.push(row);
      return clone(row);
    },
    async listLeads(companyId, limit = 100, offset = 0) {
      const rows = db.leads.filter((l) => l.companyId === companyId).reverse();
      return clone(rows.slice(offset, offset + limit));
    },

    // ---- Events / audit / usage ----
    async saveEvent(companyId, type, severity, payload) {
      const row = { id: uuid(), companyId: companyId || null, type, severity: severity || "info", payload: payload || {}, createdAt: nowIso() };
      db.events.push(row);
      return clone(row);
    },
    async listEvents(companyId, limit = 200, offset = 0) {
      const items = companyId
        ? db.events.filter((e) => e.companyId === companyId)
        : db.events;
      return clone(items.slice().reverse().slice(offset, offset + limit));
    },
    async saveAudit(entry) {
      const row = { id: uuid(), ...entry, createdAt: nowIso() };
      db.audit.push(row);
      return clone(row);
    },
    async listAudit(companyId, limit = 200) {
      const items = companyId ? db.audit.filter((a) => a.companyId === companyId) : db.audit;
      return clone(items.slice(-limit).reverse());
    },
    async incrementUsage(companyId, delta) {
      const periodStart = new Date().toISOString().slice(0, 7) + "-01"; // month bucket
      let row = db.usage.find((u) => u.companyId === companyId && u.periodStart === periodStart);
      if (!row) {
        row = {
          id: uuid(),
          companyId,
          periodStart,
          messagesIn: 0,
          messagesOut: 0,
          aiTokensIn: 0,
          aiTokensOut: 0,
          aiCostEstimate: 0,
          // Phase 4 counters (additive; default 0 keeps old readers working)
          aiMessages: 0,
          leadsCreated: 0,
          crmJobs: 0,
          channelReplies: 0,
          failedJobs: 0,
          deadLetterJobs: 0
        };
        db.usage.push(row);
      }
      row.messagesIn += delta.messagesIn || 0;
      row.messagesOut += delta.messagesOut || 0;
      row.aiTokensIn += delta.aiTokensIn || 0;
      row.aiTokensOut += delta.aiTokensOut || 0;
      row.aiCostEstimate += delta.aiCostEstimate || 0;
      row.aiMessages = (row.aiMessages || 0) + (delta.aiMessages || 0);
      row.leadsCreated = (row.leadsCreated || 0) + (delta.leadsCreated || 0);
      row.crmJobs = (row.crmJobs || 0) + (delta.crmJobs || 0);
      row.channelReplies = (row.channelReplies || 0) + (delta.channelReplies || 0);
      row.failedJobs = (row.failedJobs || 0) + (delta.failedJobs || 0);
      row.deadLetterJobs = (row.deadLetterJobs || 0) + (delta.deadLetterJobs || 0);
      return clone(row);
    },
    async getUsage(companyId) {
      const periodStart = new Date().toISOString().slice(0, 7) + "-01";
      return clone(db.usage.find((u) => u.companyId === companyId && u.periodStart === periodStart) || null);
    },
    /** Daily bucket for the AI budget (Phase 4). Day = YYYY-MM-DD (UTC). */
    async incrementDailyUsage(companyId, delta) {
      const day = new Date().toISOString().slice(0, 10);
      let row = db.usageDaily.find((u) => u.companyId === companyId && u.day === day);
      if (!row) {
        row = { id: uuid(), companyId, day, aiMessages: 0, messagesIn: 0, widgetMessages: 0 };
        db.usageDaily.push(row);
      }
      row.aiMessages += delta.aiMessages || 0;
      row.messagesIn += delta.messagesIn || 0;
      row.widgetMessages += delta.widgetMessages || 0;
      return clone(row);
    },
    async getDailyUsage(companyId, day) {
      const d = day || new Date().toISOString().slice(0, 10);
      return clone(db.usageDaily.find((u) => u.companyId === companyId && u.day === d) || null);
    },

    // ---- Durable queue (jobs) ----
    async enqueueJob(job) {
      const row = {
        id: uuid(),
        companyId: job.companyId || null,
        type: job.type,
        payload: job.payload || {},
        status: "waiting",
        attempts: 0,
        maxAttempts: job.maxAttempts ?? 5,
        runAt: job.runAt || nowIso(),
        lockedAt: null,
        lastError: null,
        createdAt: nowIso(),
        updatedAt: nowIso()
      };
      db.jobs.push(row);
      return clone(row);
    },
    async claimJob() {
      const now = Date.now();
      const job = db.jobs.find((j) => j.status === "waiting" && new Date(j.runAt).getTime() <= now);
      if (!job) return null;
      job.status = "active";
      job.attempts += 1;
      job.lockedAt = nowIso();
      job.updatedAt = nowIso();
      return clone(job);
    },
    async completeJob(id) {
      const job = db.jobs.find((j) => j.id === id);
      if (job) {
        job.status = "completed";
        job.updatedAt = nowIso();
      }
    },
    async failJob(id, error, { retryDelayMs = 1000 } = {}) {
      const job = db.jobs.find((j) => j.id === id);
      if (!job) return;
      job.lastError = String(error || "").slice(0, 1000);
      if (job.attempts >= job.maxAttempts) {
        job.status = "dead_letter";
      } else {
        job.status = "waiting";
        job.runAt = new Date(Date.now() + retryDelayMs).toISOString();
      }
      job.updatedAt = nowIso();
    },
    async listJobs({ status, limit = 100, offset = 0 } = {}) {
      let items = db.jobs;
      if (status) items = items.filter((j) => j.status === status);
      return clone(items.slice().reverse().slice(offset, offset + limit));
    },
    async queueStats() {
      const stats = { waiting: 0, active: 0, completed: 0, failed: 0, dead_letter: 0 };
      for (const j of db.jobs) stats[j.status] = (stats[j.status] || 0) + 1;
      return stats;
    },
    /**
     * Retention (Phase 7): prune old per-company events and finished jobs.
     * Audit logs are intentionally NOT pruned here (kept longer for compliance).
     */
    async pruneEvents({ olderThanDays = 90 } = {}) {
      const cutoff = Date.now() - olderThanDays * 86_400_000;
      const before = db.events.length;
      for (let i = db.events.length - 1; i >= 0; i--) {
        if (new Date(db.events[i].createdAt).getTime() < cutoff) db.events.splice(i, 1);
      }
      return { removed: before - db.events.length };
    },
    async pruneFinishedJobs({ olderThanDays = 30 } = {}) {
      const cutoff = Date.now() - olderThanDays * 86_400_000;
      const before = db.jobs.length;
      for (let i = db.jobs.length - 1; i >= 0; i--) {
        const j = db.jobs[i];
        if ((j.status === "completed" || j.status === "dead_letter") && new Date(j.updatedAt).getTime() < cutoff) {
          db.jobs.splice(i, 1);
        }
      }
      return { removed: before - db.jobs.length };
    },

    /** Waiting + active jobs for ONE company (queue-pressure guard, Phase 4). */
    async countActiveJobs(companyId) {
      let n = 0;
      for (const j of db.jobs) {
        if (j.companyId === companyId && (j.status === "waiting" || j.status === "active")) n += 1;
      }
      return n;
    },
    /**
     * Lightweight worker/queue health for the admin panel + diagnostics:
     * counts, the newest completed job time (is the worker draining?), the oldest
     * waiting job time (backlog age), and a few recent dead-letter jobs.
     */
    async queueHealth({ deadLetterLimit = 20 } = {}) {
      const stats = await this.queueStats();
      const maxBy = (rows, field) => rows.reduce((acc, r) => (!acc || r[field] > acc ? r[field] : acc), null);
      const minBy = (rows, field) => rows.reduce((acc, r) => (!acc || r[field] < acc ? r[field] : acc), null);
      const completed = db.jobs.filter((j) => j.status === "completed");
      const waiting = db.jobs.filter((j) => j.status === "waiting");
      const deadLetter = db.jobs
        .filter((j) => j.status === "dead_letter")
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
        .slice(0, deadLetterLimit)
        .map((j) => ({ id: j.id, companyId: j.companyId, type: j.type, attempts: j.attempts, lastError: j.lastError, updatedAt: j.updatedAt }));
      return {
        stats,
        lastCompletedAt: maxBy(completed, "updatedAt"),
        oldestWaitingAt: minBy(waiting, "runAt"),
        deadLetterCount: stats.dead_letter || 0,
        deadLetter
      };
    },

    // ---- Aggregate stats for readiness ----
    async globalStats() {
      const today = new Date().toISOString().slice(0, 10);
      return {
        companies: db.companies.length,
        activeCompanies: db.companies.filter((c) => c.status === "active").length,
        leads: db.leads.length,
        conversations: db.conversations.length,
        messagesToday: db.messages.filter((m) => m.createdAt.slice(0, 10) === today).length
      };
    },

    /**
     * Batched readiness inputs for ALL companies in one pass (no per-company
     * round trips). Returns compact rows: knowledge lengths, assistant counts,
     * and the set of configured field keys (secret set OR truthy value).
     */
    async readinessSnapshot() {
      const queue = await this.queueStats();
      const truthy = (v) => v !== null && v !== undefined && v !== "" && v !== false && v !== 0;
      const companies = db.companies.map((c) => {
        const kd = db.knowledge.get(c.id);
        const promptLen = (kd?.get("system_prompt")?.content || "").trim().length;
        const baseLen = (kd?.get("company_base")?.content || "").trim().length;
        const assistantCount = db.assistants.get(c.id)?.size || 0;
        const sm = db.settings.get(c.id);
        const setKeys = [];
        if (sm) for (const [k, v] of sm) if (v.secretIsSet || truthy(v.valueJson)) setKeys.push(k);
        return { id: c.id, slug: c.slug, name: c.name, status: c.status, plan: c.plan, promptLen, baseLen, assistantCount, setKeys };
      });
      return { queue, companies };
    }
  };
}
