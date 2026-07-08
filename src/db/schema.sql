-- AAA AI Control Center — multi-tenant production schema (PostgreSQL 14+).
-- Idempotent: safe to run repeatedly (CREATE ... IF NOT EXISTS).
-- Applied by tools/migrate-db.mjs.

CREATE EXTENSION IF NOT EXISTS "pgcrypto"; -- gen_random_uuid()

-- ---------------------------------------------------------------------------
-- Companies (tenants)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS companies (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                  TEXT NOT NULL,
  slug                  TEXT NOT NULL UNIQUE,
  status                TEXT NOT NULL DEFAULT 'active', -- active | paused | archived
  default_language      TEXT NOT NULL DEFAULT 'ru',
  timezone              TEXT NOT NULL DEFAULT 'Asia/Almaty',
  plan                  TEXT NOT NULL DEFAULT 'start',
  monthly_message_limit INTEGER NOT NULL DEFAULT 10000,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Users + per-company access (RBAC)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email             TEXT NOT NULL UNIQUE,
  password_hash     TEXT,
  external_auth_id  TEXT,
  role              TEXT NOT NULL DEFAULT 'operator', -- owner | admin | operator | viewer (global default)
  status            TEXT NOT NULL DEFAULT 'active',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Production auth (Phase A): token revocation + last login. Additive, idempotent.
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
-- Security hardening: email verification + 2FA (TOTP). Additive, idempotent.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret TEXT;             -- base32; only used when totp_enabled
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT false;

-- Single-use, hashed, expiring tokens for email verification + password reset.
-- Only the SHA-256 hash of the token is stored (raw token lives only in the email).
CREATE TABLE IF NOT EXISTS auth_tokens (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,            -- 'verify_email' | 'password_reset'
  token_hash  TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_lookup ON auth_tokens (type, token_hash) WHERE used_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens (user_id, type);

CREATE TABLE IF NOT EXISTS user_company_access (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id  UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  role        TEXT NOT NULL DEFAULT 'operator', -- owner | admin | operator | viewer
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, company_id)
);
CREATE INDEX IF NOT EXISTS idx_uca_company ON user_company_access(company_id);

-- ---------------------------------------------------------------------------
-- Per-company settings + secrets (secrets never returned raw)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS company_settings (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  key            TEXT NOT NULL,
  value_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  secret_is_set  BOOLEAN NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, key)
);

CREATE TABLE IF NOT EXISTS company_secrets (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  key              TEXT NOT NULL,
  encrypted_value  TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, key)
);

-- ---------------------------------------------------------------------------
-- Knowledge + assistants (per company)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS knowledge_documents (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  type           TEXT NOT NULL, -- system_prompt | company_base | faq | offer | policy | custom
  key            TEXT NOT NULL,
  title          TEXT,
  content        TEXT NOT NULL DEFAULT '',
  metadata_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, key)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_company ON knowledge_documents(company_id, type);

CREATE TABLE IF NOT EXISTS assistants (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  key                       TEXT NOT NULL,
  title                     TEXT NOT NULL,
  description               TEXT,
  keywords_json             JSONB NOT NULL DEFAULT '[]'::jsonb,
  pains_json                JSONB NOT NULL DEFAULT '[]'::jsonb,
  value_props_json          JSONB NOT NULL DEFAULT '[]'::jsonb,
  qualifying_questions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status                    TEXT NOT NULL DEFAULT 'active',
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, key)
);

-- ---------------------------------------------------------------------------
-- Conversations + messages (per company, idempotent inbound)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS conversations (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  channel          TEXT NOT NULL,
  external_user_id TEXT NOT NULL,
  user_name        TEXT DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'open',
  last_message_at  TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, channel, external_user_id)
);
CREATE INDEX IF NOT EXISTS idx_conversations_lookup ON conversations(company_id, external_user_id, channel);

CREATE TABLE IF NOT EXISTS messages (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  conversation_id      UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  channel              TEXT NOT NULL,
  external_message_id  TEXT,
  direction            TEXT NOT NULL, -- inbound | outbound
  role                 TEXT NOT NULL, -- user | assistant | system
  text                 TEXT NOT NULL DEFAULT '',
  raw_payload_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Per-company dedup: the same provider message id can exist for different companies.
CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_external
  ON messages(company_id, channel, external_message_id)
  WHERE external_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_company_created ON messages(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);

-- ---------------------------------------------------------------------------
-- Leads
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS leads (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  conversation_id   UUID REFERENCES conversations(id) ON DELETE SET NULL,
  channel           TEXT,
  name              TEXT,
  phone             TEXT,
  email             TEXT,
  business_niche    TEXT,
  interest          TEXT,
  budget            TEXT,
  comment           TEXT,
  lead_score        INTEGER DEFAULT 0,
  lead_status       TEXT NOT NULL DEFAULT 'new',
  manager_summary   TEXT,
  source_message_id UUID,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_leads_company_created ON leads(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_leads_company_status ON leads(company_id, lead_status);
CREATE INDEX IF NOT EXISTS idx_leads_company_score ON leads(company_id, lead_score);

-- ---------------------------------------------------------------------------
-- Events + audit + usage
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS events (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   UUID REFERENCES companies(id) ON DELETE CASCADE, -- nullable for system events
  type         TEXT NOT NULL,
  severity     TEXT NOT NULL DEFAULT 'info',
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_events_company_created ON events(company_id, created_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID REFERENCES companies(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action        TEXT NOT NULL,
  entity_type   TEXT,
  entity_id     TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_hash       TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_company_created ON audit_logs(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_actor_created ON audit_logs(actor_user_id, created_at);

CREATE TABLE IF NOT EXISTS usage_counters (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  period_start      DATE NOT NULL,
  period_end        DATE NOT NULL,
  messages_in       INTEGER NOT NULL DEFAULT 0,
  messages_out      INTEGER NOT NULL DEFAULT 0,
  ai_tokens_in      INTEGER NOT NULL DEFAULT 0,
  ai_tokens_out     INTEGER NOT NULL DEFAULT 0,
  ai_cost_estimate  NUMERIC(12,4) NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, period_start)
);
-- Phase 4 (per-company limits): richer monthly counters. Additive, idempotent.
ALTER TABLE usage_counters ADD COLUMN IF NOT EXISTS ai_messages       INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_counters ADD COLUMN IF NOT EXISTS leads_created     INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_counters ADD COLUMN IF NOT EXISTS crm_jobs          INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_counters ADD COLUMN IF NOT EXISTS channel_replies   INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_counters ADD COLUMN IF NOT EXISTS failed_jobs       INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_counters ADD COLUMN IF NOT EXISTS dead_letter_jobs  INTEGER NOT NULL DEFAULT 0;

-- Phase 4: daily bucket for the AI budget (dailyAiMessages limit).
CREATE TABLE IF NOT EXISTS usage_daily (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  day              DATE NOT NULL,
  ai_messages      INTEGER NOT NULL DEFAULT 0,
  messages_in      INTEGER NOT NULL DEFAULT 0,
  widget_messages  INTEGER NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, day)
);

-- ---------------------------------------------------------------------------
-- Durable job queue (Postgres-backed; SELECT ... FOR UPDATE SKIP LOCKED)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS jobs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID REFERENCES companies(id) ON DELETE CASCADE,
  type          TEXT NOT NULL,
  payload_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
  status        TEXT NOT NULL DEFAULT 'waiting', -- waiting | active | completed | failed | dead_letter
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL DEFAULT 5,
  run_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at     TIMESTAMPTZ,
  last_error    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_jobs_claim ON jobs(status, run_at);
CREATE INDEX IF NOT EXISTS idx_jobs_company ON jobs(company_id, status);
