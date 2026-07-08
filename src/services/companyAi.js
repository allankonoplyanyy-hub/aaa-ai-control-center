/**
 * Per-company AI reply generation.
 *
 * Used as a deterministic fallback when a company has no OpenAI key or the
 * provider is temporarily unavailable. The returned contract shape is consumed
 * by worker/processInbound.js and services/aiLab.js, so keep it stable.
 */
import { extractPhone } from "../utils/validate.js";

const DEFAULT_SYSTEM_PROMPT = [
  "Ты — живой AI-менеджер по продажам компании AAA AI.",
  "Общайся по-человечески: тепло, уверенно, коротко, без давления и без канцелярита.",
  "Твоя задача — понять нишу клиента, выявить потребность, объяснить ценность сайта/AI-менеджера/CRM-автоматизации, отработать возражение и довести до заявки.",
  "Если клиент пишет 'дорого' — не спорь и не давай скидку, объясни ценность через потери заявок и предложи пилот на одном канале.",
  "Если клиент пишет 'подумаю' — не дави, предложи бесплатный разбор или пример под его нишу.",
  "Всегда заканчивай одним уточняющим вопросом.",
  "Верни строго JSON: {\"reply\": string, \"intent\": string, \"lead_ready\": boolean, \"handoff_required\": boolean, \"lead_score\": number, \"lead_data\": {\"name\": string, \"phone\": string, \"interest\": string, \"business_niche\": string}, \"manager_summary\": string, \"next_best_action\": string}."
].join("\n");

export function matchAssistant(assistants, text) {
  return pickAssistant(assistants || [], text);
}

export function compileSystemPrompt({ company, knowledge = [], assistant }) {
  const byKey = Object.fromEntries((knowledge || []).map((d) => [d.key, d]));
  const systemPrompt = (byKey.system_prompt?.content || "").trim() || DEFAULT_SYSTEM_PROMPT;
  const companyBase = (byKey.company_base?.content || "").trim();
  const a = assistant || {};

  return [
    systemPrompt,
    companyBase ? `# БАЗА КОМПАНИИ\n${companyBase}` : "",
    a.title ? `# НИША / АССИСТЕНТ\n${a.title}\n${a.description || ""}` : "",
    (a.keywords || []).length ? `Ключевые слова: ${a.keywords.join(", ")}` : "",
    (a.pains || []).length ? `Боли клиента: ${a.pains.join("; ")}` : "",
    (a.valueProps || []).length ? `Ценность: ${a.valueProps.join("; ")}` : "",
    (a.qualifyingQuestions || []).length ? `Вопросы для квалификации: ${a.qualifyingQuestions.join(" | ")}` : "",
    `Компания: ${company?.name || "AAA AI"}.`,
    "Ответ должен помогать продать, но без давления: польза, конкретика, один следующий вопрос, JSON-контракт."
  ].filter(Boolean).join("\n\n");
}

export function generateCompanyReply({ company, knowledge = [], assistants = [], text }) {
  const input = String(text || "").trim();
  const normalized = input.toLowerCase();
  const phone = extractPhone(input);
  const assistant = pickAssistant(assistants, input);
  const name = extractName(input);
  const niche = detectNiche(normalized, assistant);
  const intent = detectIntent(normalized, phone);
  const companyName = company?.name || "AAA AI";
  const reply = buildReply({ intent, phone, name, niche, companyName });

  const readyToBuy = intent === "ready_to_buy";
  const leadReady = Boolean(phone);
  const handoff = leadReady || readyToBuy;
  const leadScore = leadReady ? 86 : readyToBuy ? 72 : scoreForIntent(intent);

  return {
    reply,
    contract: {
      intent,
      assistant_key: assistant?.key || null,
      lead_ready: leadReady,
      handoff_required: handoff,
      lead_score: leadScore,
      lead_data: {
        name: name || "",
        phone: phone || "",
        business_niche: niche || "",
        interest: summarizeInterest(input, intent)
      },
      manager_summary: buildSummary({ leadReady, readyToBuy, phone, niche, intent, input }),
      next_best_action: handoff
        ? "связаться, подтвердить задачу и провести бесплатный разбор"
        : "ответить по сути и задать один квалифицирующий вопрос"
    },
    tokensIn: Math.ceil(input.length / 4),
    tokensOut: Math.ceil(reply.length / 4)
  };
}

function pickAssistant(assistants, text) {
  const t = String(text || "").toLowerCase();
  for (const assistant of assistants || []) {
    for (const keyword of assistant.keywords || []) {
      if (keyword && t.includes(String(keyword).toLowerCase())) return assistant;
    }
  }
  return assistants?.find((a) => a.key === "general") || null;
}

function buildReply({ intent, phone, name, niche, companyName }) {
  const namePrefix = name ? `${name}, ` : "";
  const subject = niche || "ваш бизнес";

  if (phone) {
    return [
      `Отлично, ${namePrefix}записал контакт ${phone}. Менеджер AAA AI свяжется и подготовит разбор под вашу задачу.`,
      `Чтобы прийти уже с конкретным предложением: какая у вас ниша${niche ? ` (вижу: ${niche})` : ""} и откуда сейчас приходит больше заявок — Instagram, WhatsApp, Telegram или сайт?`
    ].join("\n\n");
  }

  switch (intent) {
    case "greeting":
      return [
        `Здравствуйте! Я AI-менеджер ${companyName}.`,
        "Мы делаем сайты, AI-менеджеров для Telegram/Instagram/WhatsApp и сайта, подключаем CRM и автоматизируем заявки, чтобы бизнес отвечал клиентам 24/7.",
        "Расскажите, в какой нише ваш бизнес и что сейчас важнее усилить — заявки, ответы клиентам или продажи?"
      ].join("\n\n");

    case "what_we_do":
      return [
        "AAA AI собирает систему продаж под ключ:",
        "• современные сайты и лендинги;\n• AI-менеджеры для Telegram, Instagram, WhatsApp и сайта;\n• интеграции с CRM: Bitrix24, AmoCRM и уведомления менеджерам;\n• автоматизация заявок, базы знаний и повторных касаний.",
        "Что вам сейчас ближе: сайт, AI-бот или полная автоматизация заявок?"
      ].join("\n\n");

    case "price":
      return [
        "Ориентир по стоимости зависит от объёма:",
        "• базовый сайт или простой AI-бот — от 300 000 тг;\n• AI-менеджер с базой знаний — от 500 000 тг;\n• AI-менеджер с CRM и несколькими каналами — от 700 000 тг;\n• полная AI-система продаж — от 1 000 000 тг.",
        "Чтобы посчитать точнее: вам нужен сайт, отдельный бот или автоматизация под ключ?"
      ].join("\n\n");

    case "school":
      return [
        "Для школы AI-менеджер работает как администратор приёмной комиссии.",
        "Он отвечает родителям про стоимость, безопасность, программу, питание и экскурсии, уточняет возраст ребёнка, собирает контакт и передаёт заявку менеджеру или в CRM.",
        "Хотите, покажу пример диалога именно для школы: от первого вопроса родителя до записи на экскурсию?"
      ].join("\n\n");

    case "website":
      return [
        "Сайт можно сделать не визиткой, а системой продаж: структура услуг, кейсы, формы заявок, AI-консультант на странице и передача лидов в Telegram или CRM.",
        "Такой сайт объясняет ценность, отвечает на вопросы и собирает заявки даже когда менеджер занят.",
        "Для какой ниши нужен сайт и нужен ли на нём AI-консультант?"
      ].join("\n\n");

    case "automation":
      return [
        "Автоматизация закрывает всю цепочку: ответы клиентам, квалификацию, сбор заявок, запись на консультацию, передачу в CRM и уведомления менеджерам.",
        "Обычно начинаем с места, где бизнес теряет деньги: медленные ответы, хаос в заявках или отсутствие повторных касаний.",
        "Где у вас сейчас чаще теряются клиенты — в каналах, CRM или на этапе продажи?"
      ].join("\n\n");

    case "crm":
      return [
        "CRM подключаем так: AI собирает имя, телефон, интерес, источник и краткое резюме диалога, после чего создаёт лид в Bitrix24, AmoCRM или отправляет уведомление в Telegram.",
        "Менеджер получает не просто 'привет', а понятную заявку с контекстом.",
        "Какая CRM у вас сейчас — Bitrix24, AmoCRM, другая или пока всё ведёте вручную?"
      ].join("\n\n");

    case "channel":
      return [
        "AI-менеджер может работать в Telegram, Instagram, WhatsApp и на сайте с одной базой знаний, чтобы ответы были одинаково качественными во всех каналах.",
        "Для старта часто берём один канал, быстро проверяем пользу, потом масштабируем на остальные.",
        "С какого канала вам удобнее начать пилот?"
      ].join("\n\n");

    case "how_it_works":
      return [
        "Работает так: клиент пишет в канал → AI отвечает по базе знаний → выявляет потребность → собирает контакт → создаёт лид → отправляет его менеджеру или в CRM.",
        "Сценарии и тон настраиваются под вашу компанию, чтобы бот не выглядел шаблонно.",
        "В какой нише показать пример такой цепочки?"
      ].join("\n\n");

    case "price_objection":
      return [
        "Понимаю, сумма может казаться большой. Но честнее считать не цену бота, а сколько заявок бизнес теряет из-за медленных ответов и ручной обработки.",
        "Чтобы не заходить сразу в большую систему, можно начать с пилота на одном канале: например Telegram или сайт. Так вы увидите пользу на реальных обращениях без лишнего риска.",
        "С какого канала вам было бы удобнее начать пилот?"
      ].join("\n\n");

    case "thinking":
      return [
        "Конечно, подумайте — это нормальное решение, давить не буду.",
        `Чтобы было проще сравнить, могу бесплатно подготовить короткий разбор под ${subject}: какой AI-менеджер подойдёт, какие вопросы он будет закрывать и где сможет приносить заявки.`,
        "Скинуть вам пример под вашу нишу?"
      ].join("\n\n");

    case "example":
      return [
        `Да, покажу пример под ${subject}.`,
        "Я могу собрать мини-сценарий: приветствие, вопросы клиенту, ответы на частые возражения, сбор контакта и передача заявки менеджеру.",
        "Какая у вас ниша и канал — Telegram, Instagram, WhatsApp или сайт?"
      ].join("\n\n");

    case "ready_to_buy":
      return [
        "Отлично, давайте оформим заявку и сделаем быстрый разбор под вашу задачу.",
        "Напишите, пожалуйста, имя, телефон, нишу и канал, где нужен AI-менеджер — после этого менеджер подготовит точный план и стоимость."
      ].join("\n\n");

    case "timeline":
      return [
        "Срок зависит от объёма. Проще всего запускать через MVP: сначала рабочий пилот на одном канале, потом CRM, база знаний и дополнительные сценарии.",
        "Вам важнее быстрый старт на одном канале или сразу полноценная система?"
      ].join("\n\n");

    default:
      return [
        `Понял. Под ${subject} можно собрать AI-систему, которая отвечает клиентам, объясняет услуги, выявляет потребность, собирает контакты и передаёт заявки менеджеру или в CRM.`,
        "В какой нише ваш бизнес и откуда сейчас приходят заявки — Instagram, WhatsApp, Telegram, сайт или звонки?"
      ].join("\n\n");
  }
}

function detectIntent(t, phone) {
  if (phone) return "lead_capture";

  if (has(t, ["хочу заказать", "оформить заказ", "оставить заявк", "запишите меня", "запиши меня", "готов начать", "давайте начнем", "давайте начнём", "хочу подключить", "берем", "берём", "куда платить"])) return "ready_to_buy";
  if (has(t, ["пример", "покажите", "покажи", "кейс", "разбор", "демо", "образец", "как будет выглядеть"])) return "example";

  if (has(t, ["школ", "садик", "детск", "родител", "экскурс", "ученик", "образован"])) return "school";
  if (has(t, ["сайт", "лендинг", "landing", "портфолио", "веб", "web", "страниц"])) return "website";
  if (has(t, ["crm", "црм", "битрикс", "bitrix", "amo", "amocrm", "интеграц"])) return "crm";
  if (has(t, ["автомат", "процесс", "отдел продаж", "теряются заявк", "теряем заявк", "рутин", "воронк"])) return "automation";
  if (has(t, ["цена", "стоимость", "стоит", "прайс", "тариф", "бюджет", "почем", "сколько стоит", "сколько будет стоить"])) return "price";
  if (has(t, ["instagram", "инстаграм", "инста", "whatsapp", "ватсап", "вотсап", "telegram", "телеграм", "бот для", "несколько канал", "все каналы"])) return "channel";
  if (has(t, ["как работает", "как это работает", "как устроен", "как происходит", "как всё работает", "как все работает"])) return "how_it_works";

  if (has(t, ["дорого", "дороговато", "дешевле", "скидк", "большая цена", "много денег", "не по карману"])) return "price_objection";
  if (has(t, ["подума", "поджума", "позже", "сомнева", "не уверен", "пока не", "сравню", "посоветуюсь", "надо подумать", "потом напишу"])) return "thinking";

  if (has(t, ["срок", "когда будет", "когда сделаете", "за сколько времени", "как быстро", "сколько по времени", "как долго"])) return "timeline";
  if (has(t, ["что вы делаете", "чем занимаетесь", "что делаете", "услуги", "что умеете", "что можете", "расскажите о", "о компании", "кто вы"])) return "what_we_do";
  if (has(t, ["привет", "здравствуй", "здравствуйте", "салам", "ассалам", "добрый день", "добрый вечер", "доброе утро", "hello"]) || t === "hi") return "greeting";

  return "general";
}

function detectNiche(t, assistant) {
  if (has(t, ["школ", "садик", "образован", "курс", "ученик"])) return "образование / школа";
  if (has(t, ["клиник", "мед", "стомат", "врач", "здоров"])) return "клиника / медицина";
  if (has(t, ["салон", "beauty", "красот", "барбер", "ногт", "бров"])) return "салон красоты";
  if (has(t, ["фитнес", "спорт", "зал", "тренер", "йог"])) return "фитнес";
  if (has(t, ["недвиж", "риел", "квартир", "новострой", "жк "])) return "недвижимость";
  if (has(t, ["магазин", "интернет-магазин", "товар", "ecommerce", "маркетплейс", "одежд"])) return "интернет-магазин / товары";
  if (has(t, ["ресторан", "кафе", "доставк", "еда", "суши", "пицц"])) return "ресторан / доставка";
  if (has(t, ["юрист", "юридич", "адвокат", "бухгалтер", "консалт"])) return "услуги / консалтинг";
  if (has(t, ["авто", "автосервис", "сто ", "шин", "детейл"])) return "авто / сервис";
  return assistant?.title && assistant.title !== "Общий" ? assistant.title : "";
}

function buildSummary({ leadReady, readyToBuy, phone, niche, intent, input }) {
  if (leadReady) {
    return `Горячий лид: ${niche || "ниша уточняется"}, контакт ${phone}. Нужно связаться и провести бесплатный разбор.`;
  }
  if (readyToBuy) {
    return `Клиент готов оформить заявку (${niche || "ниша уточняется"}), но телефон ещё не оставил. Запросить имя и телефон.`;
  }
  return `Клиент интересуется: ${summarizeInterest(input, intent)}. Следующий шаг: уточнить нишу, канал заявок и CRM.`;
}

function scoreForIntent(intent) {
  return ({
    ready_to_buy: 72,
    price: 60,
    school: 66,
    channel: 62,
    website: 58,
    crm: 65,
    automation: 68,
    example: 55,
    how_it_works: 48,
    price_objection: 50,
    thinking: 44,
    timeline: 52,
    what_we_do: 42,
    greeting: 30
  }[intent] || 45);
}

function summarizeInterest(input, intent) {
  if (input && input.length > 8) return input.slice(0, 220);
  return ({
    price: "стоимость AI-решения",
    channel: "AI-менеджер в мессенджерах",
    website: "сайт или лендинг",
    crm: "CRM-интеграция",
    automation: "автоматизация бизнеса",
    school: "AI-менеджер для школы",
    ready_to_buy: "готов оформить заявку",
    example: "пример сценария",
    what_we_do: "услуги AAA AI"
  }[intent] || "AI-автоматизация бизнеса");
}

function extractName(text) {
  const value = String(text || "");
  const lower = value.toLowerCase();
  for (const marker of ["меня зовут", "моё имя", "мое имя"]) {
    const idx = lower.indexOf(marker);
    if (idx >= 0) {
      const rest = value.slice(idx + marker.length).trim();
      const name = rest.split(/[\s,.;:!?]+/).find((part) => part && part.length >= 2);
      return name || "";
    }
  }
  return "";
}

function has(value, words) {
  return words.some((word) => value.includes(word));
}
