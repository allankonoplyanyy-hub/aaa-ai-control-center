/**
 * Outbound job handlers. Each runs as its own queued job so CRM / Telegram /
 * channel sends retry and dead-letter independently of the inbound AI step.
 * Reuses the short-lived per-company runtime cache, performs the real send,
 * records a per-company event.
 */
import { getRepo } from "../repositories/index.js";
import { getCompanyBundle } from "../services/companyRuntimeCache.js";
import { sendBitrix24, sendTelegram, sendChannelReply } from "../services/companySenders.js";
import { getCompanyLimits, checkCompanyRate } from "../services/companyLimits.js";
import { recordCompany } from "../services/metrics.js";
import { raiseAlert } from "../services/alerts.js";

async function companyBundle(companyId) {
  return (await getCompanyBundle(companyId)) || { company: null, runtime: {} };
}

/** Shared bookkeeping for CRM-style sends: counters + failure alert. */
async function recordCrmResult(repo, companyId, result) {
  if (result.sent) {
    recordCompany(companyId, { crmSent: 1, lastSuccess: true });
    await repo.incrementUsage(companyId, { crmJobs: 1 }).catch(() => {});
  } else if (result.error) {
    recordCompany(companyId, { crmFailed: 1, lastError: `crm_error: ${String(result.error).slice(0, 120)}` });
    await raiseAlert("crm_failures", { companyId, meta: { error: String(result.error).slice(0, 120) }, repo });
  } else {
    recordCompany(companyId, { crmSkipped: 1 });
  }
}

export async function processBitrix24(job) {
  const repo = getRepo();
  const { runtime } = await companyBundle(job.companyId);
  const result = await sendBitrix24(runtime, job.payload.lead);
  await repo.saveEvent(job.companyId, result.sent ? "crm.bitrix24.sent" : "crm.bitrix24.skipped", "info", {
    leadId: job.payload.lead?.id,
    ...result
  });
  await recordCrmResult(repo, job.companyId, result);
  return result;
}

export async function processTelegram(job) {
  const repo = getRepo();
  const { runtime } = await companyBundle(job.companyId);
  const result = await sendTelegram(runtime, job.payload.lead);
  await repo.saveEvent(job.companyId, result.sent ? "telegram.sent" : "telegram.skipped", "info", {
    leadId: job.payload.lead?.id,
    ...result
  });
  await recordCrmResult(repo, job.companyId, result);
  return result;
}

export async function processChannelReply(job) {
  const repo = getRepo();
  const { company, runtime } = await companyBundle(job.companyId);
  // Phase 4: per-minute outbound cap for chat auto-replies only. CRM lead pushes
  // are intentionally NOT rate-limited (losing a lead is worse than a burst).
  // Skip (not retry): retrying a rate-limited burst would just move the spike.
  const limits = getCompanyLimits(company, runtime);
  const rate = checkCompanyRate("outbound", job.companyId, limits.outboundPerMinute);
  if (!rate.allowed) {
    await repo.saveEvent(job.companyId, "channel.reply.rate_limited", "warning", {
      channel: job.payload.channel,
      used: rate.used,
      limit: rate.limit
    });
    return { sent: false, skipped: "rate_limited" };
  }
  const result = await sendChannelReply(runtime, job.payload);
  await repo.saveEvent(job.companyId, result.sent ? "channel.reply.sent" : "channel.reply.skipped", "info", {
    channel: job.payload.channel,
    externalUserId: job.payload.externalUserId,
    ...result
  });
  if (result.sent) {
    recordCompany(job.companyId, { channelSent: 1, lastSuccess: true });
    await repo.incrementUsage(job.companyId, { channelReplies: 1 }).catch(() => {});
  } else if (result.error) {
    recordCompany(job.companyId, { channelFailed: 1, lastError: `channel_error: ${String(result.error).slice(0, 120)}` });
    await raiseAlert("channel_failures", { companyId: job.companyId, meta: { channel: job.payload.channel, error: String(result.error).slice(0, 120) }, repo });
  } else {
    recordCompany(job.companyId, { channelSkipped: 1 });
  }
  return result;
}


