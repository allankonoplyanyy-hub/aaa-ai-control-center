import fs from "fs/promises";
import path from "path";
import { config } from "../config.js";
import { logger } from "../utils/logger.js";

/**
 * Loads the company knowledge base and per-niche playbooks once, then exposes a
 * compact context block that is injected into the AI system prompt. Editing the
 * files in knowledge/ changes the assistant's behavior with no code changes -
 * this is how the same backend is reused across different clients and niches.
 */
let cache = null;

const kbDir = () => path.resolve(config.knowledge.dir);

export async function loadKnowledgeBase(force = false) {
  if (cache && !force) return cache;

  const company = await readTextSafe(path.join(kbDir(), "company.md"));
  const niches = await readJsonSafe(path.join(kbDir(), "niches.json"), {});
  cache = { company, niches };
  logger.info("knowledge.loaded", {
    companyChars: company.length,
    niches: Object.keys(niches)
  });
  return cache;
}

/** Picks a niche playbook by explicit key or by keyword detection in the text. */
export function resolveNiche(niches, explicitKey, text = "") {
  if (explicitKey && niches[explicitKey]) return { key: explicitKey, ...niches[explicitKey] };

  const lower = String(text || "").toLowerCase();
  for (const [key, niche] of Object.entries(niches)) {
    const keywords = niche.keywords || [];
    if (keywords.some((kw) => lower.includes(String(kw).toLowerCase()))) {
      return { key, ...niche };
    }
  }
  if (niches[explicitKey]) return { key: explicitKey, ...niches[explicitKey] };
  if (niches.general) return { key: "general", ...niches.general };
  return null;
}

/** Builds the knowledge context string appended to the system prompt. */
export function buildKnowledgeContext(kb, niche) {
  const parts = [];
  if (kb.company?.trim()) {
    parts.push("# БАЗА ЗНАНИЙ КОМПАНИИ\n" + kb.company.trim());
  }
  if (niche) {
    parts.push(
      [
        `# НИША КЛИЕНТА: ${niche.title || niche.key}`,
        niche.description ? `Контекст: ${niche.description}` : "",
        niche.pains?.length ? `Типичные боли: ${niche.pains.join("; ")}` : "",
        niche.value_props?.length ? `Ценность для этой ниши: ${niche.value_props.join("; ")}` : "",
        niche.qualifying_questions?.length
          ? `Квалифицирующие вопросы (задавай по одному): ${niche.qualifying_questions.join(" | ")}`
          : ""
      ]
        .filter(Boolean)
        .join("\n")
    );
  }
  return parts.join("\n\n");
}

async function readTextSafe(file) {
  try {
    return stripBom(await fs.readFile(file, "utf8"));
  } catch {
    return "";
  }
}

async function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(stripBom(await fs.readFile(file, "utf8")));
  } catch {
    return fallback;
  }
}

function stripBom(value) {
  return String(value || "").replace(/^\uFEFF/, "");
}
