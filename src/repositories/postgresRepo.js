/**
 * PostgreSQL repository driver (production).
 * Mirrors the memoryRepo contract. `pg` is imported dynamically so dev/test
 * (memory mode) never require it. Validate against a live DB before production
 * (see docs/PRODUCTION_100_COMPANIES.md) — it is not exercised by the in-memory
 * test suite.
 */
export function createPostgresRepo(databaseUrl) {
  let pool = null;

  async function getPool() {
    if (pool) return pool;
    const pg = await import("pg");
    const Pool = pg.default?.Pool || pg.Pool;
    pool = new Pool({ connectionString: databaseUrl, max: 10 });
    return pool;
  }
  const q = async (text, params = []) => (await getPool()).query(text, params);
  const one = async (text, params) => (await q(text, params)).rows[0] || null;
  const many = async (text, params) => (await q(text, params)).rows;

  const company = (r) => r && ({ id: r.id, name: r.name, slug: r.slug, status: r.status, defaultLanguage: r.default_language, timezone: r.timezone, plan: r.plan, monthlyMessageLimit: r.monthly_message_limit, createdAt: r.created_at, updatedAt: r.updated_at });
  const job = (r) => r && ({ id: r.id, companyId: r.company_id, type: r.type, payload: r.payload_json, status: r.status, attempts: r.attempts, maxAttempts: r.max_attempts, runAt: r.run_at, lockedAt: r.locked_at, lastError: r.last_error, createdAt: r.created_at, updatedAt: r.updated_at });

  return {
    driver: "postgres",
    async init() {
      await getPool();
    },
    async ping() {
      try { await q("SELECT 1"); return true; } catch { return false; }
    },

    // ---- Companies ----
    async createCompany(i) {
      return company(await one(
        `INSERT INTO companies (name, slug, status, default_language, timezone, plan, monthly_message_limit)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [i.name, i.slug, i.status || "active", i.defaultLanguage || "ru", i.timezone || "Asia/Almaty", i.plan || "start", i.monthlyMessageLimit ?? 10000]
      ));
    },
    async listCompanies() { return (await many(`SELECT * FROM companies ORDER BY created_at`)).map(company); },
    async getCompanyById(id) { return company(await one(`SELECT * FROM companies WHERE id=$1`, [id])); },
    async getCompanyBySlug(slug) { return company(await one(`SELECT * FROM companies WHERE slug=$1`, [slug])); },
    async updateCompany(id, patch) {
      const sets = [], vals = [];
      const cols = { name: "name", status: "status", plan: "plan", defaultLanguage: "default_language", timezone: "timezone", monthlyMessageLimit: "monthly_message_limit" };
      for (const [k, col] of Object.entries(cols)) if (k in patch) { vals.push(patch[k]); sets.push(`${col}=$${vals.length}`); }
      if (!sets.length) return this.getCompanyById(id);
      vals.push(id);
      return company(await one(`UPDATE companies SET ${sets.join(",")}, updated_at=now() WHERE id=$${vals.length} RETURNING *`, vals));
    },
    /** Hard-delete a company; FK ON DELETE CASCADE removes all tenant-scoped rows. */
    async deleteCompany(id) {
      const r = await q(`DELETE FROM companies WHERE id=$1`, [id]);
      return (r.rowCount || 0) > 0;
    },

    // ---- Users + access ----
    async createUser(i) {
      const r = await one(`INSERT INTO users (email, password_hash, external_auth_id, role, status, email_verified) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [String(i.email).toLowerCase(), i.passwordHash || null, i.externalAuthId || null, i.role || "operator", i.status || "active", i.emailVerified ?? false]);
      return r && { id: r.id, email: r.email, role: r.role, status: r.status, emailVerified: !!r.email_verified, createdAt: r.created_at };
    },
    async getUserByEmail(email) {
      const r = await one(`SELECT * FROM users WHERE email=$1`, [String(email).toLowerCase()]);
      return r && { id: r.id, email: r.email, passwordHash: r.password_hash, role: r.role, status: r.status, tokenVersion: r.token_version || 0, emailVerified: !!r.email_verified, totpSecret: r.totp_secret || null, totpEnabled: !!r.totp_enabled, lastLoginAt: r.last_login_at || null };
    },
    async getUserById(id) {
      const r = await one(`SELECT * FROM users WHERE id=$1`, [id]);
      return r && { id: r.id, email: r.email, role: r.role, status: r.status, tokenVersion: r.token_version || 0, emailVerified: !!r.email_verified, totpSecret: r.totp_secret || null, totpEnabled: !!r.totp_enabled, lastLoginAt: r.last_login_at || null };
    },
    async listUsers({ limit = 100, offset = 0 } = {}) {
      return (await many(`SELECT id, email, role, status, email_verified, totp_enabled, last_login_at, created_at FROM users ORDER BY created_at LIMIT $1 OFFSET $2`, [limit, offset]))
        .map((r) => ({ id: r.id, email: r.email, role: r.role, status: r.status, emailVerified: !!r.email_verified, totpEnabled: !!r.totp_enabled, lastLoginAt: r.last_login_at || null, createdAt: r.created_at }));
    },
    async setEmailVerified(id, value = true) {
      const r = await one(`UPDATE users SET email_verified=$2, updated_at=now() WHERE id=$1 RETURNING id, email_verified`, [id, !!value]);
      return r && { id: r.id, emailVerified: !!r.email_verified };
    },
    async createAuthToken({ userId, type, tokenHash, expiresAt }) {
      const r = await one(`INSERT INTO auth_tokens (user_id, type, token_hash, expires_at) VALUES ($1,$2,$3,$4) RETURNING *`,
        [userId, type, tokenHash, new Date(expiresAt).toISOString()]);
      return r && { id: r.id, userId: r.user_id, type: r.type, tokenHash: r.token_hash, expiresAt: r.expires_at, usedAt: r.used_at, createdAt: r.created_at };
    },
    async consumeAuthToken(type, tokenHash) {
      const r = await one(
        `UPDATE auth_tokens SET used_at=now()
         WHERE id = (SELECT id FROM auth_tokens WHERE type=$1 AND token_hash=$2 AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1)
         RETURNING id, user_id, type`,
        [type, tokenHash]);
      return r && { id: r.id, userId: r.user_id, type: r.type };
    },
    async invalidateAuthTokens(userId, type) {
      const r = await q(`UPDATE auth_tokens SET used_at=now() WHERE user_id=$1 AND type=$2 AND used_at IS NULL`, [userId, type]);
      return r.rowCount || 0;
    },
    async setUserRole(id, role) {
      const r = await one(`UPDATE users SET role=$2, updated_at=now() WHERE id=$1 RETURNING id, email, role, status`, [id, role]);
      return r || null;
    },
    async setUserStatus(id, status) {
      const r = await one(`UPDATE users SET status=$2, updated_at=now() WHERE id=$1 RETURNING id, email, role, status`, [id, status]);
      return r || null;
    },
    async setUserPassword(id, passwordHash) {
      const r = await one(`UPDATE users SET password_hash=$2, token_version=token_version+1, updated_at=now() WHERE id=$1 RETURNING id`, [id, passwordHash]);
      return Boolean(r);
    },
    async bumpTokenVersion(id) {
      const r = await one(`UPDATE users SET token_version=token_version+1, updated_at=now() WHERE id=$1 RETURNING id`, [id]);
      return Boolean(r);
    },
    async recordLogin(id) {
      await q(`UPDATE users SET last_login_at=now() WHERE id=$1`, [id]);
    },
    async grantAccess(userId, companyId, role = "operator") {
      return one(`INSERT INTO user_company_access (user_id, company_id, role) VALUES ($1,$2,$3)
        ON CONFLICT (user_id, company_id) DO UPDATE SET role=EXCLUDED.role RETURNING *`, [userId, companyId, role]);
    },
    async revokeAccess(userId, companyId) {
      const r = await q(`DELETE FROM user_company_access WHERE user_id=$1 AND company_id=$2`, [userId, companyId]);
      return (r.rowCount || 0) > 0;
    },
    async getAccess(userId, companyId) {
      return one(`SELECT * FROM user_company_access WHERE user_id=$1 AND company_id=$2`, [userId, companyId]);
    },
    async listAccessForUser(userId) {
      return many(`SELECT * FROM user_company_access WHERE user_id=$1`, [userId]);
    },
    async listAccessForCompany(companyId) {
      return many(`SELECT * FROM user_company_access WHERE company_id=$1`, [companyId]);
    },

    // ---- Settings + secrets ----
    async setSetting(companyId, key, valueJson, secretIsSet = false) {
      await q(`INSERT INTO company_settings (company_id, key, value_json, secret_is_set) VALUES ($1,$2,$3,$4)
        ON CONFLICT (company_id, key) DO UPDATE SET value_json=EXCLUDED.value_json, secret_is_set=EXCLUDED.secret_is_set, updated_at=now()`,
        [companyId, key, JSON.stringify(valueJson ?? null), secretIsSet]);
    },
    async getSetting(companyId, key) {
      const r = await one(`SELECT value_json FROM company_settings WHERE company_id=$1 AND key=$2`, [companyId, key]);
      return r ? r.value_json : undefined;
    },
    async listSettings(companyId) {
      return (await many(`SELECT key, value_json, secret_is_set FROM company_settings WHERE company_id=$1`, [companyId]))
        .map((r) => ({ key: r.key, valueJson: r.value_json, secretIsSet: r.secret_is_set }));
    },
    async setSecret(companyId, key, value) {
      const { encryptSecret } = await import("../security/secrets.js");
      await q(`INSERT INTO company_secrets (company_id, key, encrypted_value) VALUES ($1,$2,$3)
        ON CONFLICT (company_id, key) DO UPDATE SET encrypted_value=EXCLUDED.encrypted_value, updated_at=now()`,
        [companyId, key, encryptSecret(value)]);
      await this.setSetting(companyId, key, null, true);
    },
    async getSecretValue(companyId, key) {
      const r = await one(`SELECT encrypted_value FROM company_secrets WHERE company_id=$1 AND key=$2`, [companyId, key]);
      if (!r) return "";
      const { decryptSecret } = await import("../security/secrets.js");
      return decryptSecret(r.encrypted_value);
    },
    async hasSecret(companyId, key) {
      return Boolean(await one(`SELECT 1 FROM company_secrets WHERE company_id=$1 AND key=$2`, [companyId, key]));
    },

    // ---- Knowledge + assistants ----
    async upsertKnowledge(companyId, d) {
      const r = await one(`INSERT INTO knowledge_documents (company_id, type, key, title, content, metadata_json)
        VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (company_id, key) DO UPDATE SET type=EXCLUDED.type, title=EXCLUDED.title, content=EXCLUDED.content, metadata_json=EXCLUDED.metadata_json, updated_at=now()
        RETURNING *`, [companyId, d.type, d.key, d.title || "", d.content || "", JSON.stringify(d.metadata || {})]);
      return { id: r.id, companyId, type: r.type, key: r.key, title: r.title, content: r.content, metadata: r.metadata_json, updatedAt: r.updated_at };
    },
    async getKnowledge(companyId, key) {
      const r = await one(`SELECT * FROM knowledge_documents WHERE company_id=$1 AND key=$2`, [companyId, key]);
      return r && { id: r.id, type: r.type, key: r.key, title: r.title, content: r.content, metadata: r.metadata_json };
    },
    async listKnowledge(companyId) {
      return (await many(`SELECT * FROM knowledge_documents WHERE company_id=$1`, [companyId]))
        .map((r) => ({ id: r.id, type: r.type, key: r.key, title: r.title, content: r.content, metadata: r.metadata_json }));
    },
    async upsertAssistant(companyId, a) {
      const r = await one(`INSERT INTO assistants (company_id, key, title, description, keywords_json, pains_json, value_props_json, qualifying_questions_json, status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (company_id, key) DO UPDATE SET title=EXCLUDED.title, description=EXCLUDED.description, keywords_json=EXCLUDED.keywords_json, pains_json=EXCLUDED.pains_json, value_props_json=EXCLUDED.value_props_json, qualifying_questions_json=EXCLUDED.qualifying_questions_json, status=EXCLUDED.status, updated_at=now()
        RETURNING *`,
        [companyId, a.key, a.title, a.description || "", JSON.stringify(a.keywords || []), JSON.stringify(a.pains || []), JSON.stringify(a.valueProps || []), JSON.stringify(a.qualifyingQuestions || []), a.status || "active"]);
      return this._assistant(r, companyId);
    },
    async listAssistants(companyId) {
      return (await many(`SELECT * FROM assistants WHERE company_id=$1`, [companyId])).map((r) => this._assistant(r, companyId));
    },
    async deleteAssistant(companyId, key) {
      await q(`DELETE FROM assistants WHERE company_id=$1 AND key=$2`, [companyId, key]);
      return true;
    },
    _assistant(r, companyId) {
      return { id: r.id, companyId, key: r.key, title: r.title, description: r.description, keywords: r.keywords_json, pains: r.pains_json, valueProps: r.value_props_json, qualifyingQuestions: r.qualifying_questions_json, status: r.status };
    },

    // ---- Conversations + messages ----
    async upsertConversation(companyId, { channel, externalUserId, userName }) {
      const r = await one(`INSERT INTO conversations (company_id, channel, external_user_id, user_name, last_message_at)
        VALUES ($1,$2,$3,$4,now())
        ON CONFLICT (company_id, channel, external_user_id) DO UPDATE SET user_name=COALESCE(NULLIF(EXCLUDED.user_name,''), conversations.user_name), last_message_at=now(), updated_at=now()
        RETURNING *`, [companyId, channel, externalUserId, userName || ""]);
      return { id: r.id, companyId, channel: r.channel, externalUserId: r.external_user_id, userName: r.user_name, status: r.status };
    },
    async claimInboundMessage(companyId, { conversationId, channel, externalMessageId, text, raw }) {
      // Insert relies on the partial unique index for atomic dedup.
      try {
        const r = await one(`INSERT INTO messages (company_id, conversation_id, channel, external_message_id, direction, role, text, raw_payload_json)
          VALUES ($1,$2,$3,$4,'inbound','user',$5,$6) RETURNING *`,
          [companyId, conversationId, channel, externalMessageId || null, text || "", JSON.stringify(raw || {})]);
        return { fresh: true, message: this._message(r) };
      } catch (e) {
        if (e.code === "23505") {
          const dup = await one(`SELECT * FROM messages WHERE company_id=$1 AND channel=$2 AND external_message_id=$3`, [companyId, channel, externalMessageId]);
          return { fresh: false, message: dup ? this._message(dup) : null };
        }
        throw e;
      }
    },
    async addMessage(companyId, m) {
      const r = await one(`INSERT INTO messages (company_id, conversation_id, channel, external_message_id, direction, role, text, raw_payload_json)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [companyId, m.conversationId, m.channel, m.externalMessageId || null, m.direction, m.role, m.text || "", JSON.stringify(m.raw || {})]);
      return this._message(r);
    },
    async listMessages(companyId, conversationId, limit = 50) {
      return (await many(`SELECT * FROM messages WHERE company_id=$1 AND conversation_id=$2 ORDER BY created_at DESC LIMIT $3`, [companyId, conversationId, limit])).reverse().map(this._message);
    },
    async listConversations(companyId, limit = 100, offset = 0) {
      return (await many(`SELECT * FROM conversations WHERE company_id=$1 ORDER BY last_message_at DESC NULLS LAST LIMIT $2 OFFSET $3`, [companyId, limit, offset]))
        .map((r) => ({ id: r.id, channel: r.channel, externalUserId: r.external_user_id, userName: r.user_name, status: r.status, lastMessageAt: r.last_message_at }));
    },
    _message(r) {
      return { id: r.id, companyId: r.company_id, conversationId: r.conversation_id, channel: r.channel, externalMessageId: r.external_message_id, direction: r.direction, role: r.role, text: r.text, raw: r.raw_payload_json, createdAt: r.created_at };
    },

    // ---- Leads ----
    async saveLead(companyId, l) {
      const r = await one(`INSERT INTO leads (company_id, conversation_id, channel, name, phone, email, business_niche, interest, budget, comment, lead_score, lead_status, manager_summary, source_message_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
        [companyId, l.conversationId || null, l.channel || null, l.name || null, l.phone || null, l.email || null, l.businessNiche || null, l.interest || null, l.budget || null, l.comment || null, l.leadScore || 0, l.leadStatus || "new", l.managerSummary || null, l.sourceMessageId || null]);
      return { id: r.id, companyId, ...l, createdAt: r.created_at };
    },
    async listLeads(companyId, limit = 100, offset = 0) {
      return many(`SELECT * FROM leads WHERE company_id=$1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`, [companyId, limit, offset]);
    },

    // ---- Events / audit / usage ----
    async saveEvent(companyId, type, severity, payload) {
      const r = await one(`INSERT INTO events (company_id, type, severity, payload_json) VALUES ($1,$2,$3,$4) RETURNING *`,
        [companyId || null, type, severity || "info", JSON.stringify(payload || {})]);
      return { id: r.id, companyId: r.company_id, type: r.type, severity: r.severity, payload: r.payload_json, createdAt: r.created_at };
    },
    async listEvents(companyId, limit = 200, offset = 0) {
      const rows = companyId
        ? await many(`SELECT * FROM events WHERE company_id=$1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`, [companyId, limit, offset])
        : await many(`SELECT * FROM events ORDER BY created_at DESC LIMIT $1 OFFSET $2`, [limit, offset]);
      return rows.map((r) => ({ id: r.id, companyId: r.company_id, type: r.type, severity: r.severity, payload: r.payload_json, createdAt: r.created_at }));
    },
    async saveAudit(e) {
      const r = await one(`INSERT INTO audit_logs (company_id, actor_user_id, action, entity_type, entity_id, metadata_json, ip_hash)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [e.companyId || null, e.actorUserId || null, e.action, e.entityType || null, e.entityId || null, JSON.stringify(e.metadata || {}), e.ipHash || null]);
      return { id: r.id, action: r.action, createdAt: r.created_at };
    },
    async listAudit(companyId, limit = 200) {
      const rows = companyId
        ? await many(`SELECT * FROM audit_logs WHERE company_id=$1 ORDER BY created_at DESC LIMIT $2`, [companyId, limit])
        : await many(`SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT $1`, [limit]);
      return rows;
    },
    async incrementUsage(companyId, d) {
      const r = await one(`INSERT INTO usage_counters (company_id, period_start, period_end, messages_in, messages_out, ai_tokens_in, ai_tokens_out, ai_cost_estimate,
          ai_messages, leads_created, crm_jobs, channel_replies, failed_jobs, dead_letter_jobs)
        VALUES ($1, date_trunc('month', now())::date, (date_trunc('month', now()) + interval '1 month - 1 day')::date, $2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (company_id, period_start) DO UPDATE SET
          messages_in = usage_counters.messages_in + EXCLUDED.messages_in,
          messages_out = usage_counters.messages_out + EXCLUDED.messages_out,
          ai_tokens_in = usage_counters.ai_tokens_in + EXCLUDED.ai_tokens_in,
          ai_tokens_out = usage_counters.ai_tokens_out + EXCLUDED.ai_tokens_out,
          ai_cost_estimate = usage_counters.ai_cost_estimate + EXCLUDED.ai_cost_estimate,
          ai_messages = usage_counters.ai_messages + EXCLUDED.ai_messages,
          leads_created = usage_counters.leads_created + EXCLUDED.leads_created,
          crm_jobs = usage_counters.crm_jobs + EXCLUDED.crm_jobs,
          channel_replies = usage_counters.channel_replies + EXCLUDED.channel_replies,
          failed_jobs = usage_counters.failed_jobs + EXCLUDED.failed_jobs,
          dead_letter_jobs = usage_counters.dead_letter_jobs + EXCLUDED.dead_letter_jobs,
          updated_at = now()
        RETURNING *`,
        [companyId, d.messagesIn || 0, d.messagesOut || 0, d.aiTokensIn || 0, d.aiTokensOut || 0, d.aiCostEstimate || 0,
          d.aiMessages || 0, d.leadsCreated || 0, d.crmJobs || 0, d.channelReplies || 0, d.failedJobs || 0, d.deadLetterJobs || 0]);
      return r;
    },
    async getUsage(companyId) {
      return one(`SELECT * FROM usage_counters WHERE company_id=$1 AND period_start = date_trunc('month', now())::date`, [companyId]);
    },
    /** Daily bucket for the AI budget (Phase 4). Day = current UTC date. */
    async incrementDailyUsage(companyId, d) {
      return one(`INSERT INTO usage_daily (company_id, day, ai_messages, messages_in, widget_messages)
        VALUES ($1, (now() at time zone 'utc')::date, $2,$3,$4)
        ON CONFLICT (company_id, day) DO UPDATE SET
          ai_messages = usage_daily.ai_messages + EXCLUDED.ai_messages,
          messages_in = usage_daily.messages_in + EXCLUDED.messages_in,
          widget_messages = usage_daily.widget_messages + EXCLUDED.widget_messages,
          updated_at = now()
        RETURNING *`,
        [companyId, d.aiMessages || 0, d.messagesIn || 0, d.widgetMessages || 0]);
    },
    async getDailyUsage(companyId, day) {
      return day
        ? one(`SELECT * FROM usage_daily WHERE company_id=$1 AND day=$2::date`, [companyId, day])
        : one(`SELECT * FROM usage_daily WHERE company_id=$1 AND day=(now() at time zone 'utc')::date`, [companyId]);
    },

    // ---- Durable queue ----
    async enqueueJob(jb) {
      const r = await one(`INSERT INTO jobs (company_id, type, payload_json, max_attempts, run_at)
        VALUES ($1,$2,$3,$4, COALESCE($5, now())) RETURNING *`,
        [jb.companyId || null, jb.type, JSON.stringify(jb.payload || {}), jb.maxAttempts ?? 5, jb.runAt || null]);
      return job(r);
    },
    async claimJob() {
      const r = await one(`UPDATE jobs SET status='active', attempts=attempts+1, locked_at=now(), updated_at=now()
        WHERE id = (SELECT id FROM jobs WHERE status='waiting' AND run_at<=now() ORDER BY run_at FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING *`);
      return job(r);
    },
    async completeJob(id) { await q(`UPDATE jobs SET status='completed', updated_at=now() WHERE id=$1`, [id]); },
    async failJob(id, error, { retryDelayMs = 1000 } = {}) {
      await q(`UPDATE jobs SET
        status = CASE WHEN attempts >= max_attempts THEN 'dead_letter' ELSE 'waiting' END,
        run_at = CASE WHEN attempts >= max_attempts THEN run_at ELSE now() + ($2 || ' milliseconds')::interval END,
        last_error = $3, updated_at = now()
        WHERE id=$1`, [id, String(retryDelayMs), String(error || "").slice(0, 1000)]);
    },
    async listJobs({ status, limit = 100, offset = 0 } = {}) {
      const rows = status
        ? await many(`SELECT * FROM jobs WHERE status=$1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`, [status, limit, offset])
        : await many(`SELECT * FROM jobs ORDER BY created_at DESC LIMIT $1 OFFSET $2`, [limit, offset]);
      return rows.map(job);
    },
    async queueStats() {
      const rows = await many(`SELECT status, count(*)::int AS n FROM jobs GROUP BY status`);
      const stats = { waiting: 0, active: 0, completed: 0, failed: 0, dead_letter: 0 };
      for (const r of rows) stats[r.status] = r.n;
      return stats;
    },
    /** Waiting + active jobs for ONE company (queue-pressure guard, Phase 4). */
    async countActiveJobs(companyId) {
      const r = await one(`SELECT count(*)::int AS n FROM jobs WHERE company_id=$1 AND status IN ('waiting','active')`, [companyId]);
      return r?.n || 0;
    },
    /**
     * Retention (Phase 7): prune old per-company events and finished jobs.
     * Audit logs are intentionally NOT pruned here (kept longer for compliance).
     */
    async pruneEvents({ olderThanDays = 90 } = {}) {
      const r = await one(
        `WITH del AS (DELETE FROM events WHERE created_at < now() - ($1 || ' days')::interval RETURNING 1)
         SELECT count(*)::int AS n FROM del`,
        [String(olderThanDays)]
      );
      return { removed: r?.n || 0 };
    },
    async pruneFinishedJobs({ olderThanDays = 30 } = {}) {
      const r = await one(
        `WITH del AS (DELETE FROM jobs WHERE status IN ('completed','dead_letter') AND updated_at < now() - ($1 || ' days')::interval RETURNING 1)
         SELECT count(*)::int AS n FROM del`,
        [String(olderThanDays)]
      );
      return { removed: r?.n || 0 };
    },
    /**
     * Lightweight worker/queue health: counts, newest completed job time (is the
     * worker draining?), oldest waiting job time (backlog age), recent dead-letter.
     */
    async queueHealth({ deadLetterLimit = 20 } = {}) {
      const stats = await this.queueStats();
      const lc = await one(`SELECT max(updated_at) AS t FROM jobs WHERE status='completed'`);
      const ow = await one(`SELECT min(run_at) AS t FROM jobs WHERE status='waiting'`);
      const dl = await many(
        `SELECT id, company_id, type, attempts, last_error, updated_at FROM jobs WHERE status='dead_letter' ORDER BY updated_at DESC LIMIT $1`,
        [deadLetterLimit]
      );
      return {
        stats,
        lastCompletedAt: lc?.t || null,
        oldestWaitingAt: ow?.t || null,
        deadLetterCount: stats.dead_letter || 0,
        deadLetter: dl.map((r) => ({ id: r.id, companyId: r.company_id, type: r.type, attempts: r.attempts, lastError: r.last_error, updatedAt: r.updated_at }))
      };
    },

    async globalStats() {
      const c = await one(`SELECT count(*)::int total, count(*) FILTER (WHERE status='active')::int active FROM companies`);
      const l = await one(`SELECT count(*)::int n FROM leads`);
      const m = await one(`SELECT count(*)::int n FROM messages WHERE created_at::date = now()::date`);
      return { companies: c?.total || 0, activeCompanies: c?.active || 0, leads: l?.n || 0, messagesToday: m?.n || 0 };
    },

    /**
     * Batched readiness inputs for ALL companies — 5 queries total instead of
     * O(companies) round trips. value_json is JSONB; a key is "configured" when
     * its secret flag is set or the value is truthy.
     */
    async readinessSnapshot() {
      const queue = await this.queueStats();
      const companies = await many(`SELECT id, slug, name, status, plan FROM companies ORDER BY created_at`);
      const settings = await many(`SELECT company_id, key, value_json, secret_is_set FROM company_settings`);
      const knowledge = await many(`SELECT company_id, key, length(content) AS len FROM knowledge_documents WHERE key IN ('system_prompt','company_base')`);
      const assistants = await many(`SELECT company_id, count(*)::int AS n FROM assistants GROUP BY company_id`);

      const truthy = (v) => v !== null && v !== undefined && v !== "" && v !== false && v !== 0;
      const setByCo = new Map();
      for (const r of settings) {
        if (!(r.secret_is_set || truthy(r.value_json))) continue;
        if (!setByCo.has(r.company_id)) setByCo.set(r.company_id, []);
        setByCo.get(r.company_id).push(r.key);
      }
      const klen = new Map();
      for (const r of knowledge) {
        const o = klen.get(r.company_id) || {};
        if (r.key === "system_prompt") o.promptLen = Number(r.len) || 0;
        if (r.key === "company_base") o.baseLen = Number(r.len) || 0;
        klen.set(r.company_id, o);
      }
      const acount = new Map(assistants.map((r) => [r.company_id, r.n]));

      return {
        queue,
        companies: companies.map((c) => ({
          id: c.id, slug: c.slug, name: c.name, status: c.status, plan: c.plan,
          promptLen: klen.get(c.id)?.promptLen || 0,
          baseLen: klen.get(c.id)?.baseLen || 0,
          assistantCount: acount.get(c.id) || 0,
          setKeys: setByCo.get(c.id) || []
        }))
      };
    }
  };
}
