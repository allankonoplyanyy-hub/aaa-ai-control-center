/**
 * Idempotent seed of the default company from legacy single-tenant files.
 * Called at server boot and by tools/seed-default-company.mjs.
 */
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { config } from "../config.js";
import { hashPassword } from "../auth/password.js";
import { getRepo } from "../repositories/index.js";
import { DEFAULT_COMPANY_SLUG } from "../tenancy/resolveCompany.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

async function readText(rel) {
  try {
    return await fs.readFile(path.join(projectRoot, rel), "utf8");
  } catch {
    return "";
  }
}
async function readJson(rel, fallback) {
  try {
    return JSON.parse(await fs.readFile(path.join(projectRoot, rel), "utf8"));
  } catch {
    return fallback;
  }
}

export async function seedDefaultCompany() {
  const repo = getRepo();
  let company = await repo.getCompanyBySlug(DEFAULT_COMPANY_SLUG);
  if (!company) {
    company = await repo.createCompany({
      name: config.company.name || "AAA AI",
      slug: DEFAULT_COMPANY_SLUG,
      defaultLanguage: config.company.language || "ru"
    });
  }

  const companyMd = await readText("knowledge/company.md");
  const systemPrompt = await readText("prompts/system-prompt.md");
  const niches = await readJson("knowledge/niches.json", {});

  if (companyMd) await repo.upsertKnowledge(company.id, { type: "company_base", key: "company_base", title: "РљРѕРјРїР°РЅРёСЏ", content: companyMd });
  if (systemPrompt) await repo.upsertKnowledge(company.id, { type: "system_prompt", key: "system_prompt", title: "System prompt", content: systemPrompt });

  for (const [key, n] of Object.entries(niches || {})) {
    await repo.upsertAssistant(company.id, {
      key,
      title: n.title || key,
      description: n.description || "",
      keywords: n.keywords || [],
      pains: n.pains || [],
      valueProps: n.value_props || [],
      qualifyingQuestions: n.qualifying_questions || []
    });
  }
  await seedBootstrapOwner(repo);
  return company;
}

async function seedBootstrapOwner(repo) {
  const explicitEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const explicitPassword = process.env.ADMIN_PASSWORD || "";
  const useDevDefault = !["production", "test"].includes(config.env) && !explicitEmail && !explicitPassword;
  const email = explicitEmail || (useDevDefault ? "owner@aaa.test" : "");
  const password = explicitPassword || (useDevDefault ? "Aaa12345!" : "");

  if (!email || !password || password.length < 8) return;

  const existing = await repo.getUserByEmail(email);
  if (existing) return;

  await repo.createUser({
    email,
    passwordHash: hashPassword(password),
    role: process.env.ADMIN_ROLE || "owner",
    status: "active",
    emailVerified: true
  });
}


