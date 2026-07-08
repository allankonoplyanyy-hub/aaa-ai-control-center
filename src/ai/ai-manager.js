import fs from "fs/promises";
import path from "path";
import { config } from "../config.js";
import { logger } from "../utils/logger.js";
import { fetchWithTimeout, withRetry, isRetryableHttp } from "../utils/retry.js";
import { parseAiContract } from "./contract.js";
import { loadKnowledgeBase, resolveNiche, buildKnowledgeContext } from "../knowledge/knowledge-base.js";
import { extractPhone } from "../utils/validate.js";

let cachedPrompt = "";

export function clearSystemPromptCache() {
  cachedPrompt = "";
}

export async function generateAiManagerReply(conversation, inboundMessage) {
  const kb = await loadKnowledgeBase();
  const niche = resolveNiche(kb.niches, config.company.niche, inboundMessage.text);

  if (!config.openai.apiKey) {
    return generateDemoReply(inboundMessage.text, niche);
  }

  try {
    const systemPrompt = await buildSystemPrompt(kb, niche);
    const history = conversation.messages
      .slice(-config.openai.historyLimit)
      .map((message) => ({
        role: message.role === "assistant" ? "assistant" : "user",
        content: String(message.text || "")
      }))
      .filter((m) => m.content);

    const body = {
      model: config.openai.model,
      temperature: config.openai.temperature,
      max_tokens: config.openai.maxTokens,
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: systemPrompt }, ...history, { role: "user", content: inboundMessage.text }]
    };

    const data = await withRetry(
      async () => {
        const response = await fetchWithTimeout(
          "https://api.openai.com/v1/chat/completions",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${config.openai.apiKey}`
            },
            body: JSON.stringify(body)
          },
          config.openai.timeoutMs
        );

        if (!response.ok) {
          const text = await response.text();
          const error = new Error(`OpenAI request failed: ${response.status}`);
          error.statusCode = response.status;
          error.body = text.slice(0, 300);
          throw error;
        }
        return response.json();
      },
      {
        retries: config.openai.maxRetries,
        baseDelayMs: 700,
        shouldRetry: isRetryableHttp,
        onRetry: (error, attempt) => logger.warn("openai.retry", { attempt, error: String(error?.message || error) })
      }
    );

    const content = data.choices?.[0]?.message?.content || "";
    return parseAiContract(content, inboundMessage.text);
  } catch (error) {
    logger.error("openai.failed_fallback_demo", { error: String(error?.message || error) });
    const demo = generateDemoReply(inboundMessage.text, niche);
    return { ...demo, tags: [...demo.tags, "ai_fallback"], meta: { parseError: false, fallback: true } };
  }
}

async function buildSystemPrompt(kb, niche) {
  const prompt = await getSystemPrompt();
  const context = buildKnowledgeContext(kb, niche);
  return (
    prompt
      .replaceAll("{{COMPANY_NAME}}", config.company.name)
      .replaceAll("{{COMPANY_NICHE}}", niche?.title || config.company.niche)
      .replaceAll("{{LANGUAGE}}", config.company.language) + (context ? `\n\n${context}` : "")
  );
}

function generateDemoReply(text, niche) {
  const normalized = String(text || "").toLowerCase();
  const phone = extractPhone(text);
  const base = baseContract(text, niche);

  if (phone) {
    return {
      ...base,
      intent: "lead_capture",
      segment: "hot",
      stage: "handoff",
      lead_score: 88,
      lead_ready: true,
      handoff_required: true,
      tags: ["lead_ready", "contact_shared"],
      lead_data: { ...base.lead_data, phone },
      manager_summary: "Клиент оставил контакт и готов к консультации по AI-автоматизации.",
      next_best_action: "передать менеджеру и уточнить нишу/канал",
      reply:
        "Спасибо, контакт зафиксировал. Передам заявку менеджеру AAA AI, чтобы он уточнил задачу и предложил подходящий вариант. Чтобы подготовить разговор точнее: какая у вас ниша и где сейчас приходят заявки - Instagram, WhatsApp, сайт или звонки?"
    };
  }

  if (containsAny(normalized, ["привет", "здравств", "салам", "добрый", "hello", "hi"]) && normalized.trim().length <= 35) {
    return {
      ...base,
      intent: "greeting",
      lead_score: 35,
      tags: ["greeting"],
      reply:
        "Здравствуйте! Я AI-менеджер AAA AI. Помогаю быстро понять, какой цифровой сотрудник нужен бизнесу: для Instagram, WhatsApp, сайта, CRM или полной обработки заявок. Подскажите, для какой ниши вы хотите автоматизацию?"
    };
  }

  if (containsAny(normalized, ["цена", "стоимость", "сколько", "прайс", "стоит", "тариф", "бюджет"])) {
    return {
      ...base,
      intent: "price",
      lead_score: 58,
      tags: ["price_question"],
      reply:
        "Стоимость зависит от трех вещей: каналов, глубины AI-сценария и CRM-интеграций. Простой старт обычно считают от 300 000 тг, рабочая система с CRM - от 700 000 тг, production-решение под Instagram/WhatsApp/CRM - от 1 000 000 тг. Чтобы не гадать, скажите: вам нужен один канал или сразу Instagram + WhatsApp?"
    };
  }

  if (containsAny(normalized, ["дорого", "подума", "сомнева", "позже", "не уверен", "сравн", "конкурент"])) {
    return {
      ...base,
      intent: "objection",
      segment: "warm",
      lead_score: 52,
      tags: ["objection", "soft_follow_up"],
      reply:
        "Понимаю, это не покупка ради красивого бота. Смысл в том, чтобы заявки не терялись, ответы шли быстрее, а менеджеры занимались уже горячими клиентами. Можно начать с небольшого пилота на одном канале и посмотреть цифры. Какой канал сейчас важнее проверить первым?"
    };
  }

  if (containsAny(normalized, ["школ", "садик", "дет", "образован", "родител", "экскурс"])) {
    return {
      ...base,
      intent: "niche_example",
      lead_score: 62,
      tags: ["education", "school_example"],
      lead_data: { ...base.lead_data, business_niche: "Образование / школа" },
      reply:
        "Для школы AI-менеджер может отвечать родителям 24/7: стоимость, программа, безопасность, питание, классы, экскурсия. Он мягко выявляет возраст ребенка, важные критерии родителей и доводит до записи на экскурсию. Хотите пример сценария именно для частной школы или для детского сада?"
    };
  }

  if (containsAny(normalized, ["crm", "битрикс", "bitrix", "amo", "лид", "заявк", "менеджер"])) {
    return {
      ...base,
      intent: "crm",
      lead_score: 60,
      tags: ["crm", "lead_routing"],
      reply:
        "CRM-связка работает так: клиент пишет, AI задает 1-2 уточняющих вопроса, собирает контакт, присваивает score и передает заявку менеджеру в Bitrix24 или Telegram. В CRM можно передавать имя, телефон, интерес, источник, резюме диалога и следующий шаг. Какая CRM у вас сейчас используется?"
    };
  }

  if (containsAny(normalized, ["инст", "instagram", "директ", "direct", "meta"])) {
    return {
      ...base,
      intent: "instagram",
      lead_score: 61,
      tags: ["instagram"],
      reply:
        "Для Instagram нужен бизнес-аккаунт, подключение к Meta/webhook или провайдеру и логика ответов. AI будет отвечать в Direct, квалифицировать клиента, собирать телефон и отправлять лид менеджеру. У вас Instagram уже переведен в Business/Professional аккаунт?"
    };
  }

  if (containsAny(normalized, ["whatsapp", "ватс", "вацап", "уатсап", "вотсап", "wa"])) {
    return {
      ...base,
      intent: "whatsapp",
      lead_score: 61,
      tags: ["whatsapp"],
      reply:
        "Для WhatsApp можно подключать WhatsApp Business API или провайдера. AI отвечает на входящие, уточняет потребность, собирает контакт, делает follow-up и передает лид в CRM. Вам нужен только входящий менеджер или еще автоматические повторные касания?"
    };
  }

  if (containsAny(normalized, ["сайт", "лендинг", "презентац", "упаков", "дизайн", "web"])) {
    return {
      ...base,
      intent: "website_or_presentation",
      lead_score: 57,
      tags: ["website", "presentation"],
      reply:
        "Да, можно собрать связку: сайт объясняет ценность, AI-менеджер отвечает 24/7, CRM фиксирует заявки, а презентация помогает продавать решение владельцу бизнеса. Для какой сферы вы хотите сделать сайт или AI-воронку?"
    };
  }

  if (containsAny(normalized, ["n8n", "сенд", "sendpulse", "manychat", "make", "конструктор"])) {
    return {
      ...base,
      intent: "platform_comparison",
      lead_score: 55,
      tags: ["platform_comparison"],
      reply:
        "Конструкторы удобны для старта, но у них есть лимиты: подписки, ограничения каналов и сложность кастомной логики. Собственный backend дает больше контроля: свои промты, база знаний, лиды, CRM, логи и расширяемые интеграции. Сейчас вы хотите заменить n8n/SendPulse или просто сделать более надежную основу?"
    };
  }

  if (containsAny(normalized, ["как работает", "архитект", "схема", "процесс", "workflow", "воронк"])) {
    return {
      ...base,
      intent: "workflow_explanation",
      lead_score: 50,
      tags: ["workflow"],
      reply:
        "Схема простая: канал получает сообщение, backend проверяет webhook, AI отвечает по базе знаний, затем система сохраняет диалог, оценивает готовность лида и отправляет заявку в CRM/Telegram. Самое важное - правильно описать базу знаний и сценарий продаж. Какой процесс вы хотите автоматизировать первым?"
    };
  }

  const nicheHint = niche?.qualifying_questions?.[0];
  return {
    ...base,
    intent: "general",
    lead_data: { ...base.lead_data, business_niche: niche && niche.key !== "general" ? niche.title : "" },
    reply:
      "Понял. Я могу помочь разобрать, какой AI-менеджер нужен бизнесу: канал, сценарий, база знаний, CRM и follow-up. " +
      (nicheHint || "Расскажите, чем занимается бизнес, где приходят заявки и что сейчас больше всего теряется: скорость ответа, квалификация или передача менеджеру?")
  };
}

function baseContract(text, niche) {
  return {
    reply: "",
    intent: "consultation",
    segment: "warm",
    stage: "qualification",
    lead_score: 45,
    lead_ready: false,
    handoff_required: false,
    follow_up_needed: true,
    follow_up_delay_hours: 24,
    tags: niche?.key ? [niche.key] : [],
    lead_data: {
      name: "",
      phone: "",
      business_niche: niche && niche.key !== "general" ? niche.title || niche.key : "",
      interest: "",
      budget: "",
      comment: text || ""
    },
    manager_summary: "",
    next_best_action: "задать уточняющий вопрос",
    meta: { parseError: false, demo: true }
  };
}

async function getSystemPrompt() {
  if (cachedPrompt) return cachedPrompt;
  cachedPrompt = await fs.readFile(path.resolve("prompts", "system-prompt.md"), "utf8");
  return cachedPrompt;
}

function containsAny(value, keywords) {
  return keywords.some((keyword) => value.includes(keyword));
}

