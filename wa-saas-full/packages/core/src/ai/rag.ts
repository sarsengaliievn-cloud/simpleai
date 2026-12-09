import { searchChunks, searchChunksByWords, type SearchHit } from '@wa/db';
import { contentWords, blendScore, stem } from './lexical.js';
import { toLead, mergeLead, leadFromUnderstanding, leadFromText, leadMissing, leadStarted, leadNote, leadLines, leadAsks, recentlyAsked, isQuestion, addQuestion, applyShops, type Lead, type LeadField, type LeadContext } from '../lead.js';
import { getAIFor, resolveAI, type AIChoice } from './factory.js';
import { estimateTokens } from './chunk.js';
import { buildSystemPrompt, type AIConfigLike } from './prompt.js';
import type { ChatMessage } from './provider.js';
import { understandMessage, type Understanding } from './understand.js';
import {
  loadCatalog, searchCatalog, catalogBlock, storesLine, storesInfo, sizeAvailability, photoLink, productLink, shownProductIds, shopCities, cityKey,
  type Catalog, type CatalogMatch, type CatalogSource,
} from '../catalog.js';

export type AnswerResult = {
  answer: string;
  /** Итоговая уверенность 0..100 после проверки по найденным фрагментам. */
  confidence: number;
  modelConfidence: number;
  topScore: number;
  needsHuman: boolean;
  hits: SearchHit[];
  /** Расход для баланса: генерация и эмбеддинг вопроса. */
  usage: { inputTokens: number; outputTokens: number; embedTokens: number };
  /** Каким ИИ отвечали — для списания по цене модели. */
  ai: AIChoice;
  /** Как бот понял сообщение: переписанный вопрос, намерение, модель, размер. */
  understanding?: Understanding | null;
  /** Что нашлось в каталоге склада. */
  catalog?: { mode: CatalogMatch['mode']; count: number; error?: string } | null;
  /** Клиент готов купить: что известно и чего не хватает. */
  order?: OrderDraft | null;
  /** Фото подобранных моделей — бот отправит их после ответа. */
  photos?: Array<{ url: string; caption: string }>;
  /** Пишет не покупатель (сотрудничество, реклама, вакансия) — про товары не отвечаем. */
  partner?: { lang: 'ru' | 'kk' } | null;
  /** Жалоба на купленное (брак, качество, возврат) — обращение в отдел лояльности (Сенім). */
  complaint?: { lang: 'ru' | 'kk' } | null;
  /** Возврат, обмен, брак — сразу менеджеру, без ответа бота. */
  managerOnly?: boolean;
  /** Заявка на покупку после этого сообщения (с тем, что клиент сказал раньше) — сохранить в сделку. */
  lead?: Lead;
  /** Клиент сам просит менеджера или звонок. */
  humanRequest?: boolean;
};

export type OrderField = LeadField;
export type OrderDraft = {
  missing: OrderField[];
  lang: 'ru' | 'kk';
  /** Для менеджера: модель, размер, цена, город, доставка, оплата, наличие. */
  summary: string;
  /** В сделку: «Зимние ботинки (арт. 1234), размер 41». */
  product: string;
  amount: number | null;
  /** В сделку: «Астана · Казпочта · Kaspi». */
  comment: string;
};

/** Ниже этого совпадения считаем, что в базе знаний ответа просто нет. */
const MIN_RELEVANCE = 0.35;

/*
 * Приветствие и «спасибо» в базе знаний не ищем: ответа там нет, и раньше
 * бот на «Здравствуйте» звал менеджера. Признаём такую реплику, только если
 * в ней есть приветствие или благодарность и кроме них ничего — «да» или
 * «ок» в ответ на вопрос бота сюда не попадут.
 */
const SMALLTALK_CORE = new Set([
  'привет', 'приветствую', 'здравствуйте', 'здравствуй', 'здрасте', 'здрасьте', 'добрый', 'доброе', 'доброй',
  'салем', 'сәлем', 'салам', 'сәлеметсіз', 'сәлеметсізбе', 'салеметсиз', 'салеметсизбе', 'саламатсызба',
  'ассаляму', 'ассалям', 'ассалам', 'ассаламу', 'алейкум', 'алейкуму', 'уалейкум', 'қайырлы', 'кайырлы',
  'саламатсыз', 'саламатсызба', 'сәлеметсіздер', 'салеметсиздер', 'амансыз', 'амансызба', 'армысыз', 'армысыздар', 'уағалейкум',
  'ассалаумағалейкум', 'ассалаумагалейкум', 'ассаламағалейкум', 'ассаламагалейкум', 'ассалаумалейкум', 'салем', 'салеметсизбе',
  'salem', 'salam', 'salemetsiz', 'salemetsizbe', 'salametsiz', 'assalaumagaleikum', 'assalamualaikum', 'rahmet', 'rakhmet', 'raxmet',
  'hi', 'hello', 'hey', 'спасибо', 'спс', 'благодарю', 'рахмет', 'рақмет', 'thanks', 'thank',
  'дела', 'қалайсыз', 'калайсыз', 'қалай', 'калай', 'жағдай', 'жагдай',
]);
const SMALLTALK_EXTRA = new Set([
  'день', 'вечер', 'утро', 'ночи', 'таң', 'кеш', 'күн', 'тан', 'кун', 'как', 'ваши', 'у', 'вас', 'вам', 'большое',
  'огромное', 'you', 'very', 'much', 'ок', 'окей', 'ok', 'хорошо', 'понятно', 'ясно', 'отлично', 'супер', 'ладно',
  'пожалуйста', 'и', 'еще', 'ещё', 'всё', 'все', 'норм', 'класс', 'круто', 'жақсы', 'жаксы', 'көп', 'коп', 'бе', 'ба', 'ме', 'ма',
  'be', 'ba', 'me', 'ma', 'kop', 'kөp', 'zhaksy', 'jaksy', 'ok', 'okay', 'уалейкум', 'алейкум', 'ассалам', 'сау', 'болыңыз', 'болыныз',
]);

/** «Ассалаумағаликум», «Ассаламуалейкум», «Саламатсызба» — как ни напиши. */
const GREETING_WORD = /^(а?с+ал+[ая]м?[уа]?м?[ау]?[ғг]?[ау]?л[еэаи]?й?к[уөо]м|у[ағ]+[ау]?л[еэаи]?й?к[уөо]м|с[әа]л[еә]м[еәа]тс[іиы]з(б[еа]|дер)?|салам[ао]тс[ыи]з(ба)?|сәлем|салем)$/;

export function isSmallTalk(text: string): boolean {
  const words = text.toLowerCase().replace(/ё/g, 'е').match(/[\p{L}]+/gu) ?? [];
  if (words.length === 0 || words.length > 8) return false;
  const core = (w: string) => SMALLTALK_CORE.has(w) || SMALLTALK_CORE.has(w.replace(/е/g, 'ё')) || GREETING_WORD.test(w);
  const extra = (w: string) => SMALLTALK_EXTRA.has(w) || SMALLTALK_EXTRA.has(w.replace(/е/g, 'ё'));
  return words.some(core) && words.every((w) => core(w) || extra(w));
}

const SMALLTALK_NOTE =
  'Фрагментов базы знаний для этого сообщения нет: клиент просто здоровается или благодарит. ' +
  'Ответь коротко и тепло на его языке: поздоровайся или ответь на благодарность и спроси, чем можешь помочь. ' +
  'Ничего не говори о товарах, ценах, наличии и доставке. Верни confidence 100 и needs_human = false.';

/** Только «спасибо» — это не начало разговора, заявку не начинаем. */
const THANKS = /спасибо|спс|благодар|рахмет|рақмет|rahmet|rakhmet|raxmet|thank/i;

/**
 * Клиент поздоровался — бот здоровается в ответ, спрашивает, как дела, и
 * сразу начинает заявку. Без «чем могу помочь?»: клиент ждал бы, а менеджер
 * получил бы пустой диалог.
 */
function greetingNote(asks: string[], greeted: boolean) {
  return 'Фрагментов базы знаний для этого сообщения нет: клиент здоровается. ' +
    `Поздоровайся в ответ на его языке${greeted ? '' : ' (ты ещё не здоровался в этом диалоге — представься, как сказано в инструкции)'}, ` +
    'спроси, как у него дела (по-казахски: «Қалыңыз қалай?»), и в том же сообщении спроси для заказа: ' +
    `${asks.join(' и ')}. Коротко, одним сообщением, без «чем могу помочь». ` +
    'Ничего не говори о ценах, наличии и доставке. Верни confidence 100 и needs_human = false.';
}

/** Клиент сам просит человека или звонок — не держим его заявкой. */
export const HUMAN_Q = /менеджер|оператор|жив(ой|ым|ому)\s+человек|позвоните|перезвоните|созвон|наберите\s+мне|хабарлас|қоңырау\s*(шал|соғ)|коңырау|звонок|маманмен|маманға|маманга/i;

/**
 * Возврат, обмен, брак, претензия, «деньги отправил» — решает человек. Бот здесь только вредит:
 * пообещает лишнее или, как было, ответит «чем могу помочь?».
 */
export const MANAGER_ONLY_Q = /ақша\s*(жібер|сал|аудар|түсір)|акша\s*(жибер|сал|аудар)|төлед(ім|ік)|төлеп\s*(қойд|жібер)|толед(им|ик)|оплатил|перевел|перевёл|скинул[аи]?\s*(деньг|оплат|чек)|отправил[аи]?\s*(деньг|оплат|чек)|чек\s*(скинул|отправил|жібер)|возврат|вернуть|верните|обмен|обменя|поменять|брак|претензи|не подош|не подход|қайтар|ауыстыр|алмастыр|сәйкес кел|сай кел|үлкен бол|кіші бол|улкен бол|киши бол|үлкен боп|кіші боп|ақау|акау|жыртыл/i;

/** Казахские буквы — точно казахский, даже если половина слов русские («41 размер бірақ үлкен»). */
const KK_LETTERS = /[әғқңөұүһі]/i;
export function clientLang(text: string, guess?: 'ru' | 'kk'): 'ru' | 'kk' | undefined {
  return KK_LETTERS.test(text) ? 'kk' : guess;
}

/** Казахский, набранный русскими буквами: «Саламатсыз ба», «калайсыз», «бар ма». */
const KK_WORDS = /(^|[^а-яё])(саламатсыз|салеметсиз|салем|салам|калайсыз|калыныз|жагдай|рахмет|жаксы|канша|кандай|кайда|керек|алгым|келеди|бар\s+ма|бар\s+ба|жок|иа|ия)($|[^а-яё])/i;

/** Язык короткой реплики без разбора моделью: казахские буквы или слова — kk. */
export function guessLang(text: string): 'ru' | 'kk' {
  return clientLang(text) ?? (KK_WORDS.test(text.toLowerCase()) || !/[а-яё]/i.test(text) ? 'kk' : 'ru');
}

/**
 * Где магазин и когда работает: «адрес қандай», «қайда орналасқансыздар»,
 * «где вы находитесь», «до скольки работаете», «жұмыс уақыты».
 */
export const ADDRESS_Q = /адрес|мекен\s*-?\s*жай|қайда|кайда|где\s+(вы|ваш|наход|магазин|бутик|можно\s+(посмотр|пример|купит))|доехать|добраться|проехать|как\s+(вас\s+)?найти|локаци|геолок|2\s?гис|2gis|филиал|точк[аи]\s+продаж|оффлайн|офлайн|дүкен(дер)?(іңіз|іңіздер)?\s*(қайда|бар\s*ма)|график|режим\s+работ|час(ы|ов)\s+работ|во\s+сколько\s+(открыв|закрыв|работ)|до\s+скольк|с\s+скольк|открыт[ыо]|жұмыс\s+(уақыт|кесте)|жумыс\s+уакыт|нешеге\s+дейін|қаншаға\s+дейін|сағат\s+неше/i;

/**
 * Короткий ответ клиенту, когда бот отдаёт его человеку: клиент видит, что
 * его услышали, а не ждёт в тишине. Обращение — как у клиента («брат», «апа»).
 * `sample` — последние сообщения клиента (язык и обращение берём оттуда).
 */
export function handoffAck(sample: string, guess?: 'ru' | 'kk') {
  const t = sample.toLowerCase();
  const lang = clientLang(sample, guess) ?? (/[а-яё]/.test(t) ? 'ru' : 'kk');
  // \b в JS не работает с кириллицей — границы слова проверяем сами.
  const word = (w: string) => new RegExp(`(^|[^а-яёәғқңөұүһі])(${w})($|[^а-яёәғқңөұүһі])`, 'i').test(t);
  const who = word('брат|братан|братишка|бро') ? 'брат'
    : word('апа|апай|әпке|апке') ? 'апа'
    : word('бауырым|бауыр') ? 'бауырым'
    : word('қарындас|карындас') ? 'қарындас'
    : '';
  const lead = (s: string) => (who ? `${who[0]!.toUpperCase()}${who.slice(1)}, ${s[0]!.toLowerCase()}${s.slice(1)}` : s);
  return lang === 'kk'
    ? lead('Түсіндім! Менеджерге беремін — жақын арада жауап береді.')
    : lead('Понял вас! Передаю менеджеру — он скоро ответит.');
}

/** Вопрос о своём заказе: «где моя посылка», «когда отправите», «тапсырысым қайда». */
export const ORDER_STATUS_Q = /заказ|посылк|трек|отправ|доставк|придёт|придет|где мо[йяиё]|тапсырыс|сәлемдеме|посылка|жеткіз|жіберд|қашан кел|почт/i;

export async function answerQuestion(params: {
  companyId: string;
  company: { name: string; description?: string | null; city?: string | null };
  config: AIConfigLike & { confidenceThreshold: number; aiProvider?: string | null; aiModel?: string | null };
  question: string;
  history?: ChatMessage[];
  /** Каталог склада: наличие, размеры и цены берутся отсюда. */
  catalog?: CatalogSource | null;
  /** Заказы клиента из склада (shopOrdersBlock) — для вопросов «где мой заказ». */
  orders?: string | null;
  /** Вопросы воронки: что спросить клиента после ответа (funnelAskBlock). */
  funnel?: string | null;
  /** Заявка, собранная раньше (Deal.lead). */
  lead?: unknown;
  /** В вопросе есть описание фото клиента — «[Фото клиента: …]». */
  photo?: boolean;
}): Promise<AnswerResult> {
  const choice = resolveAI(params.config);
  const ai = getAIFor(choice);

  if (isSmallTalk(params.question)) {
    const known = toLead(params.lead);
    const missing = leadMissing(known);
    const greeting = !THANKS.test(params.question) && missing.length > 0;
    const lang = guessLang(params.question);
    const greeted = (params.history ?? []).some((m) => m.role === 'assistant');
    // На приветствие — один вопрос заявки: «Қалыңыз қалай?» уже вопрос.
    const skip = recentlyAsked((params.history ?? []).filter((m) => m.role === 'assistant').slice(-2).map((m) => m.content));
    const first = leadAsks(known, { skip, max: 1 });
    const note = greeting ? greetingNote(first.map((f) => ASK[lang][f]), greeted) : SMALLTALK_NOTE;
    const result = await ai.generate({
      system: buildSystemPrompt(params.config, params.company),
      messages: normalizeHistory([
        ...(params.history ?? []),
        { role: 'user', content: `${note}\n\nСообщение клиента: ${params.question}` },
      ]),
    });
    const parsed = parseAnswer(result.text);
    // Модель промолчала — на приветствие всё равно отвечаем и начинаем заявку.
    const answer = parsed.answer || (greeting ? greetingFallback(lang, first) : '');
    return {
      answer,
      confidence: answer ? (parsed.answer ? parsed.confidence : 100) : 0,
      modelConfidence: parsed.confidence,
      topScore: 0,
      needsHuman: !answer || (!greeting && parsed.needsHuman),
      hits: [],
      usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens, embedTokens: 0 },
      ai: choice,
      lead: known,
    };
  }

  // ── 1. Понять, что спрашивают ────────────────────────────
  // Разговорный казахский, смесь языков, «а 42 есть?» со ссылкой на прошлое —
  // модель переписывает вопрос нормально и достаёт модель, размер, город.
  const history = params.history ?? [];
  let inputTokens = 0;
  let outputTokens = 0;
  let u: Understanding | null = null;
  try {
    const r = await understandMessage(ai, params.question, history);
    u = r.understanding;
    inputTokens += r.inputTokens;
    outputTokens += r.outputTokens;
  } catch (error) {
    // Не разобрали — отвечаем по исходному тексту, как раньше.
    console.warn('[ai] разбор сообщения не удался:', (error as Error).message.slice(0, 200));
  }
  const query = u?.query && u.query !== params.question ? u.query : params.question;

  // Не покупатель: маркетплейс, реклама, поставщик, вакансия. Рассказывать
  // ему цены и оплату бессмысленно — вежливо отвечаем и отдаём людям.
  if (u?.intent === 'partner') {
    return {
      answer: '', confidence: 100, modelConfidence: 100, topScore: 0, needsHuman: false, hits: [],
      usage: { inputTokens, outputTokens, embedTokens: 0 }, ai: choice,
      understanding: u, partner: { lang: u.lang },
    };
  }

  // Жалоба на купленное: не продаём дальше — обращение в Сенім (бот просит
  // подробности и фото, диалог уходит менеджеру, склад ставит задачу).
  if (u?.intent === 'complaint') {
    return {
      answer: '', confidence: 100, modelConfidence: 100, topScore: 0, needsHuman: false, hits: [],
      usage: { inputTokens, outputTokens, embedTokens: 0 }, ai: choice,
      understanding: u, complaint: { lang: u.lang },
    };
  }

  // Возврат, обмен, брак: условия из базы бот назовёт, но решает менеджер —
  // после ответа диалог всё равно уходит человеку.
  const managerOnly = MANAGER_ONLY_Q.test(params.question);

  // Просит менеджера или позвонить — сразу человеку, без расспросов.
  if (HUMAN_Q.test(params.question)) {
    return {
      answer: '', confidence: 0, modelConfidence: 0, topScore: 0, needsHuman: true, hits: [],
      usage: { inputTokens, outputTokens, embedTokens: 0 }, ai: choice,
      understanding: u, humanRequest: true,
      lead: mergeLead(toLead(params.lead), leadFromUnderstanding(u)),
    };
  }

  // ── 2. Склад ───────────────────────────────────────────────
  let catalog: Catalog | null = null;
  let match: CatalogMatch | null = null;
  let catalogError: string | undefined;
  // Склад нужен, если клиент спрашивает о наличии, просит подобрать, берёт —
  // или просто прислал карточку модели с сайта (ссылка, артикул).
  const linksModel = /#p=|артикул|\bарт\.?\s*[\w-]{2,}/i.test(params.question)
    || (!!params.catalog?.productUrl && params.catalog.productUrl.includes('{id}') && params.question.includes(params.catalog.productUrl.split('{id}')[0]!));
  const wantsCatalog = linksModel || (!!u && (['stock', 'pick', 'buy'].includes(u.intent) || !!u.article || !!u.model || !!u.size || !!u.kind));
  // «Адрес қандай?» — адреса магазинов берём со склада, а не ждём базу знаний.
  // «Тапсырысым қайда?» — это про заказ, а не про адрес магазина.
  const aboutOrder = ORDER_STATUS_Q.test(params.question) && !/адрес|мекен|дүкен|магазин|бутик|график|жұмыс|работа/i.test(params.question);
  const wantsStores = !aboutOrder && ADDRESS_Q.test(`${params.question}\n${query}`);
  let storesCtx = '';
  if (params.catalog?.url && wantsStores && !wantsCatalog) {
    try { storesCtx = storesInfo(await loadCatalog(params.catalog)); }
    catch (error) { console.warn('[ai] адреса со склада недоступны:', (error as Error).message.slice(0, 200)); }
  }
  if (params.catalog?.url && wantsCatalog) {
    try {
      catalog = await loadCatalog(params.catalog);
      const context = [...history.map((m) => m.content), params.question].join('\n');
      const shown = shownProductIds(history.filter((m) => m.role === 'assistant').map((m) => m.content), params.catalog.productUrl);
      match = searchCatalog(catalog, {
        article: u?.article, model: u?.model, kind: u?.kind, size: u?.size, gender: u?.gender, season: u?.season,
        color: u?.color, maxPrice: u?.maxPrice, context, exclude: shown, pick: u?.intent === 'pick',
      }, params.catalog.productUrl);
      // Подбор показываем, только когда клиент о нём просил; карточка модели — всегда.
      if (match.mode === 'pick' && u && !['stock', 'pick', 'buy'].includes(u.intent)) match = { ...match, mode: 'none', items: [] };
    } catch (error) {
      catalogError = (error as Error).message.slice(0, 200);
      console.warn('[ai] каталог недоступен:', catalogError);
    }
  }
  const catalogInfo = params.catalog?.url && wantsCatalog
    ? { mode: match?.mode ?? 'none', count: match?.items.length ?? 0, ...(catalogError ? { error: catalogError } : {}) }
    : null;

  // ── 3. Заявка: бот готовит продажу ──────────────────────
  // Что клиент сказал сейчас — поверх того, что уже знали (хранится в
  // сделке). Последний недостающий пункт пришёл в этом сообщении — заявка
  // готова, сразу менеджеру. Иначе бот отвечает и спрашивает следующий пункт.
  const stored = toLead(params.lead);
  // Где есть магазины — со склада: клиенту из Өскемена не предлагаем
  // «заберёте в магазине», в Астане не спрашиваем «какой магазин».
  let leadCtx: LeadContext | undefined;
  if (params.catalog?.url && !managerOnly) {
    const cat = catalog ?? await loadCatalog(params.catalog).catch(() => null);
    if (cat) leadCtx = { cities: shopCities(cat), cityKey };
  }
  // Размер и город — и из самого текста: «37 размер», «Астана» не теряются,
  // даже если разбор моделью их упустил. Разбор модели — поверх.
  const lead = applyShops(mergeLead(mergeLead(stored, leadFromText(params.question)), leadFromUnderstanding(u)), leadCtx);
  const leadChanged = JSON.stringify(lead) !== JSON.stringify(stored);
  const leadDone = leadChanged && leadStarted(lead) && leadMissing(lead).length === 0 && !managerOnly;
  const order = leadDone && u ? draftOrder(u, catalog, match, params.catalog ?? null, lead) : null;
  const orderResult = (spent = { input: 0, output: 0, embed: 0 }): AnswerResult => ({
    answer: '', confidence: 100, modelConfidence: 100, topScore: 0, needsHuman: false, hits: [],
    usage: { inputTokens: inputTokens + spent.input, outputTokens: outputTokens + spent.output, embedTokens: spent.embed }, ai: choice,
    understanding: u, catalog: catalogInfo, order, lead,
  });
  if (order && order.missing.length === 0) return orderResult();

  // ── 4. База знаний: ищем и по исходному тексту, и по переписанному ──
  // Серия из нескольких сообщений («42 размер» / «классика» / «рассрочка
  // есть?») — каждое ищем отдельно, иначе вопрос про рассрочку тонет в общем
  // смысле и бот на него не отвечает.
  // Приветствия («Қайырлы кеш», «Здравствуйте») в поиск не берём: иначе
  // находится заметка, которая тоже начинается с «Саламатсыз ба!», и бот
  // отвечает ценой вместо ответа на вопрос о доставке.
  const lines = params.question.split('\n').map((l) => l.trim()).filter((l) => l.length >= 3 && !isSmallTalk(l));
  const asked = lines.join('\n') || params.question;
  const texts = [...new Set([query, asked, ...(lines.length > 1 ? lines.slice(-4) : [])])];
  const embedTokens = texts.reduce((sum, t) => sum + estimateTokens(t), 0);
  const embeddings = await ai.embed(texts);
  const found = new Map<string, SearchHit>();
  for (const embedding of embeddings) {
    if (!embedding) continue;
    for (const h of await searchChunks(params.companyId, embedding, 5)) {
      const prev = found.get(h.chunkId);
      if (!prev || prev.score < h.score) found.set(h.chunkId, h);
    }
  }
  // По словам: фрагмент, где есть всё, что написал клиент, — главный
  // кандидат, даже если «по смыслу» он набрал всего 0,5.
  // Фото: описание картинки («чёрные ботинки, мех») размывает совпадение —
  // по словам ищем подпись клиента и «фото клиента»: так находится документ
  // «Клиент прислал фото» с готовым ответом владельца.
  const wordTexts = params.photo ? [...texts, params.question.replace(/\[Фото клиента:[^\]]*\]/g, ' фото клиента ')] : texts;
  const wordSets = [...new Map(wordTexts.map((t) => [t, contentWords(t)])).values()].filter((w) => w.length > 0);
  const stems = [...new Set(wordSets.flat().map(stem))];
  // Сбой поиска по словам не должен ронять ответ: остаётся поиск по смыслу.
  const byWords = await searchChunksByWords(params.companyId, stems).catch((e) => {
    console.warn('[ai] поиск по словам не удался:', (e as Error).message.slice(0, 200));
    return [];
  });
  for (const h of byWords) {
    if (!found.has(h.chunkId)) found.set(h.chunkId, h);
  }
  for (const [id, h] of found) found.set(id, { ...h, score: blendScore(h.score, wordSets, h.content) });
  const hits = [...found.values()].sort((a, b) => b.score - a.score).slice(0, texts.length > 2 ? 7 : 5);
  const relevant = hits.filter((h) => h.score >= MIN_RELEVANCE);
  const topScore = relevant[0]?.score ?? 0;

  const stock = catalog && match && match.mode !== 'none' && params.catalog
    ? [catalogBlock(catalog, match, params.catalog), storesLine(catalog)].filter(Boolean).join('\n\n')
    : '';
  if (wantsStores && catalog && !storesCtx) storesCtx = storesInfo(catalog);

  // Спрашивает про свой заказ — отвечаем по данным склада, без менеджера.
  const ordersCtx = params.orders?.trim() && u?.intent !== 'buy' && ORDER_STATUS_Q.test(`${params.question}\n${query}`)
    ? params.orders.trim() : '';

  // Бот готовит продажу: отвечает и спрашивает следующий пункт заявки.
  // Не в разговоре о заказе, адресе магазина и возврате — там свой вопрос.
  const selling = !managerOnly && !ordersCtx && !storesCtx;
  // Спрашиваем оплату — варианты только из базы знаний, не «наличные или карта».
  if (selling && leadMissing(lead).slice(0, 2).includes('payment')) {
    leadCtx = { ...leadCtx, payments: await paymentMethods(params.companyId) };
  }
  // Не повторяем вопрос, который бот задал в последних двух сообщениях, а
  // клиент на него не ответил. Клиент сам что-то спросил — максимум один
  // вопрос для заказа: сначала его вопрос.
  const asking = isQuestion(params.question);
  const askOpts = {
    skip: recentlyAsked(history.filter((m) => m.role === 'assistant').slice(-2).map((m) => m.content)),
    max: asking ? 1 : 2,
  };
  const leadAsk = selling ? leadNote(lead, leadCtx, askOpts) : '';
  // Заявка не собрана — менеджеру клиента не отдаём: на чего не знаем,
  // честно говорим «уточнит менеджер» и продолжаем спрашивать.
  const collecting = selling && !order && leadMissing(lead).length > 0;
  const noBasis = relevant.length === 0 && !stock;

  // Ни базы, ни склада — до модели даже не идём: дешевле и честнее. Пока
  // собираем заявку — идём: нужно ответить клиенту и спросить следующий пункт.
  if (noBasis && !ordersCtx && !storesCtx && !collecting) {
    return {
      answer: '',
      confidence: 0,
      modelConfidence: 0,
      topScore,
      needsHuman: true,
      hits,
      usage: { inputTokens, outputTokens, embedTokens },
      ai: choice,
      understanding: u,
      catalog: catalogInfo,
      managerOnly,
      lead,
    };
  }

  // Склад — первым и главнее базы знаний: в базе может быть общее «смотрите
  // каталог», а клиент спрашивает про конкретную модель, которая есть в блоке.
  const context = [
    ordersCtx
      ? `${ordersCtx}\n\nНа вопросы клиента о его заказе (статус, отправка, трек) отвечай только по блоку ЗАКАЗЫ. Сроков доставки, которых там нет, не обещай. Есть трек — дай его и ссылку для отслеживания.`
      : '',
    storesCtx
      ? `${storesCtx}\n\nНа вопрос, где магазин, назови адреса из блока МАГАЗИНЫ — сначала в городе клиента, если он известен. График работы называй, только если он есть во фрагментах базы знаний. ` +
        'В конце задай ОДИН вопрос: в какой магазин и когда клиенту удобно подойти (по-казахски: «Қай дүкенге, қашан келе аласыз?») — чтобы понять, придёт ли он. Если он уже сказал, что придёт, — не спрашивай, а скажи, что ждём.'
      : '',
    stock
      ? `${stock}\n\nНаличие, размеры и цены бери только из блока КАТАЛОГ — это данные склада на сейчас, они важнее базы знаний. Называя модель, добавь её ссылку из каталога. Точное количество пар не называй.`
      : '',
    relevant.length
      ? `Фрагменты базы знаний:\n\n${relevant.map((h, i) => `[${i + 1}] Источник: ${h.documentTitle}\n${h.content}`).join('\n\n---\n\n')}`
      : '',
  ].filter(Boolean).join('\n\n===\n\n');

  const result = await ai.generate({
    system: buildSystemPrompt(params.config, params.company),
    messages: normalizeHistory([
      ...history,
      {
        role: 'user',
        content: `${context}\n\n---\n\n${dialogNote(history, params.question, clientLang(params.question.split('\n').at(-1) ?? params.question, u?.lang))}Вопрос клиента: ${params.question}${query !== params.question ? `\n(Смысл вопроса: ${query})` : ''}${
          params.funnel && !managerOnly && !leadAsk && !storesCtx ? `\n\n${params.funnel}` : ''
        }${
          managerOnly ? '\n(Это решает менеджер — возврат, обмен, брак или клиент сообщает, что оплатил. Коротко ответь: условия из базы знаний (для оплаты — поблагодари) и скажи, что менеджер сейчас проверит и подключится. Ничего не обещай и не подтверждай оплату сам. Нечего сказать по базе — needs_human = true.)' : ''
        }${
          leadAsk ? `\n\n${leadAsk}` : ''
        }${
          collecting && noBasis ? `\n\n${NO_FACTS_NOTE}` : ''
        }${
          params.photo ? `\n\n${PHOTO_NOTE}` : ''
        }`,
      },
    ]),
  });

  const parsed = parseAnswer(result.text);

  // Модель склонна завышать уверенность в себе, поэтому итог ограничиваем
  // качеством найденных фрагментов: нет опоры в базе — нет высокой оценки.
  // Ответ по данным склада опирается на каталог, а не на базу знаний.
  // Клиент дал данные для заявки — ответ «спасибо, а какой размер?» опирается
  // на заявку, а не на базу знаний.
  const confidence = stock || ordersCtx || storesCtx || (leadAsk && leadChanged) || (collecting && noBasis)
    ? parsed.confidence
    : Math.min(parsed.confidence, Math.round(topScore * 100));

  const photos = match?.mode === 'pick' && params.catalog?.photoUrl
    ? match.items.slice(0, 3).map((i) => ({
        url: photoLink(params.catalog!, i.id),
        caption: `${i.name} — ${new Intl.NumberFormat('ru-RU').format(i.price).replace(/[\u00a0\u202f]/g, ' ')} ₸${productLink(params.catalog!, i.id) ? `\n${productLink(params.catalog!, i.id)}` : ''}`,
      })).filter((p) => p.url)
    : [];

  let needsHuman = parsed.needsHuman || confidence < params.config.confidenceThreshold;
  // База не помогла — для покупателя лучше уточнить заказ, чем звать менеджера.
  if (order && (needsHuman || !parsed.answer)) return orderResult({ input: result.inputTokens, output: result.outputTokens, embed: embedTokens });

  // Собираем заявку: не знаем ответа — не выдумываем и не бросаем клиента.
  // «Это уточнит менеджер» + следующий пункт заявки; вопрос — менеджеру в заявку.
  let answer = parsed.answer;
  let leadOut = lead;
  if (collecting) {
    // Ответ модели оставляем — он живой и по делу. Заменяем шаблоном только
    // пустой ответ или цену, взятую не со склада и не из уверенной базы.
    const invented = !stock && (noBasis || confidence < params.config.confidenceThreshold) && PRICE_RE.test(answer);
    // «Менеджер уточнит» — только на настоящий вопрос клиента, на который нет
    // ответа. Не на «Ассалаумағалейкум» и не на «Астана», «37 размер».
    const unknown = asking && (parsed.needsHuman || invented || !answer);
    if (!answer || invented) {
      const lang = clientLang(params.question.split('\n').at(-1) ?? params.question, u?.lang) ?? 'ru';
      answer = leadFallback(lang, leadAsks(lead, askOpts), unknown, params.photo);
    }
    if (unknown) leadOut = addQuestion(lead, params.question);
    needsHuman = false;
  }

  return {
    answer,
    confidence,
    modelConfidence: parsed.confidence,
    topScore,
    needsHuman,
    hits,
    usage: { inputTokens: inputTokens + result.inputTokens, outputTokens: outputTokens + result.outputTokens, embedTokens },
    ai: choice,
    understanding: u,
    catalog: catalogInfo,
    photos,
    managerOnly,
    lead: leadOut,
  };
}

/**
 * Подсказка модели о ходе диалога. Без неё каждый ответ звучит как первый:
 * снова «Здравствуйте, я виртуальный консультант…», снова ссылка на каталог
 * и «напишите имя и город» — клиент получает одно и то же по кругу.
 */
export function dialogNote(history: ChatMessage[], question: string, lang?: 'ru' | 'kk') {
  const notes: string[] = [];
  // Инструкция владельца часто написана по-русски, и модель отвечает
  // по-русски даже на казахский вопрос. Язык клиента — явно.
  if (lang === 'kk') notes.push('Клиент пишет по-казахски — ответь по-казахски.');
  else if (lang === 'ru') notes.push('Клиент пишет по-русски — ответь по-русски.');
  if (history.some((m) => m.role === 'assistant')) {
    notes.push('Ты уже отвечал этому клиенту: не здоровайся и не представляйся снова, не повторяй ссылки, условия и просьбы, которые уже были в твоих сообщениях выше.');
  }
  if (question.split('\n').filter((l) => l.trim()).length > 1) {
    notes.push('Клиент прислал несколько сообщений подряд — ответь на все его вопросы одним коротким сообщением.');
  }
  return notes.length ? `(${notes.join(' ')})\n\n` : '';
}

/**
 * Заказ для менеджера из собранной заявки: что клиент сказал, плюс цена,
 * наличие размера по магазинам и ссылка, если модель нашлась на складе.
 */
export function draftOrder(u: Understanding, catalog: Catalog | null, match: CatalogMatch | null, source: CatalogSource | null, lead: Lead): OrderDraft {
  const item = match?.mode === 'product' && match.items.length === 1 ? match.items[0]! : null;
  const size = lead.size;
  const modelText = item ? `${item.name}${item.article ? ` (арт. ${item.article})` : ''}` : lead.want;

  const product = [modelText, size ? `размер ${size}` : ''].filter(Boolean).join(', ');
  const comment = [lead.name, lead.city, lead.delivery, lead.address, lead.payment].filter(Boolean).join(' · ');
  const lines = leadLines({ ...lead, want: modelText });
  if (item) lines.splice(2, 0, `Цена: ${new Intl.NumberFormat('ru-RU').format(item.price).replace(/[\u00a0\u202f]/g, ' ')} ₸`);
  if (item && size && catalog) {
    const { here, order } = sizeAvailability(catalog, item, size);
    lines.push(here.length ? `Наличие ${size}: ${here.join('; ')}` : order.length ? `Наличие ${size}: только на складе, под заказ` : `Наличие ${size}: нет ни в одном магазине`);
  }
  if (item && source) {
    const link = productLink(source, item.id);
    if (link) lines.push(link);
  }
  return {
    missing: leadMissing(lead),
    lang: u.lang,
    summary: lines.filter(Boolean).join('\n'),
    product,
    amount: item?.price ?? null,
    comment,
  };
}

const ASK: Record<'ru' | 'kk', Record<OrderField, string>> = {
  ru: { name: 'как вас зовут', want: 'что ищете', size: 'какой размер', city: 'из какого вы города', delivery: 'доставка или заберёте в магазине', address: 'адрес доставки', payment: 'как удобнее оплатить' },
  kk: { name: 'атыңыз кім', want: 'не іздеп жүрсіз', size: 'қандай размер киесіз', city: 'қай қаладан боласыз', delivery: 'жеткізу ме, әлде дүкеннен аласыз ба', address: 'жеткізу мекенжайы', payment: 'қалай төлейсіз' },
};

const NO_FACTS_NOTE = '(В базе знаний и на складе нет данных по этому сообщению. Если клиент спрашивает факт — цену, наличие, сроки, условия, — не выдумывай: скажи своими словами, что уточнишь у менеджера и напишешь, и верни needs_human = true. Если это приветствие, «???» или ответ клиента на твой вопрос — просто ответь по-человечески и продолжи, needs_human = false; про менеджера тогда не пиши.)';

/**
 * Фото клиента: модель видит не картинку, а её описание. Похожие со склада —
 * как «похожие», не как «та самая»; артикул на фото — точное совпадение.
 */
const PHOTO_NOTE = '(Клиент прислал фото товара. Ты видишь не фото, а его описание в квадратных скобках «[Фото клиента: …]». ' +
  'Если на фото виден артикул или название и такая модель есть на складе — это она, назови цену. ' +
  'Иначе найди по описанию похожие модели на складе и назови их как «похожие» с ценой и ссылкой — не утверждай, что это точно та же модель. ' +
  'Похожих нет — не выдумывай: скажи, что модель и цену уточнит менеджер, и верни needs_human = true. ' +
  'Не пересказывай клиенту описание фото.)';

/**
 * Способы оплаты из базы знаний: строки фрагмента, где говорится об оплате
 * («Kaspi, Halyk, Kaspi Red, рассрочка на 12 месяцев»). Нет в базе — пусто.
 */
const PAY_LINE = /оплат|төле|kaspi|каспи|halyk|халык|рассроч|бөліп|нал(ичн|ом)|карт/i;
export async function paymentMethods(companyId: string) {
  const hits = await searchChunksByWords(companyId, ['оплат', 'kaspi', 'рассроч', 'төлем']).catch(() => []);
  const best = hits
    .map((h) => ({ h, n: (h.content.match(new RegExp(PAY_LINE.source, 'gi')) ?? []).length }))
    .sort((a, b) => b.n - a.n)[0];
  if (!best || best.n < 2) return '';
  const lines = best.h.content.split(/\n+/).map((l) => l.trim()).filter((l) => PAY_LINE.test(l));
  return lines.join(' ').replace(/\s+/g, ' ').slice(0, 400);
}

/** Цена в ответе: «38 900 ₸», «28900 тг». */
const PRICE_RE = /\d[\d\s\u00a0\u202f]{1,}\s*(₸|тг|тенге|теңге)/i;

/**
 * Ответ без модели, когда собираем заявку: на неизвестный вопрос — честно
 * «уточнит менеджер», и следующий пункт заявки (не больше двух).
 */
export function leadFallback(lang: 'ru' | 'kk', missing: OrderField[], unknown: boolean, photo = false) {
  const parts = missing.slice(0, 2).map((f) => ASK[lang][f]);
  const list = parts.join(lang === 'kk' ? ' және ' : ' и ');
  if (lang === 'kk') {
    const head = unknown
      ? photo ? 'Фотоны көрдім! Бұл модельді және бағасын менеджерден нақтылап, жазамын.' : 'Бұл сұрақты менеджерден нақтылап, сізге жазамын.'
      : 'Рахмет!';
    return list ? `${head} ${list[0]!.toUpperCase()}${list.slice(1)}?` : head;
  }
  const head = unknown
    ? photo ? 'Фото получили! Модель и цену уточню у менеджера и напишу.' : 'Это уточню у менеджера и напишу вам.'
    : 'Спасибо!';
  return list ? `${head} Подскажите, пожалуйста, ${list}?` : head;
}

/** Приветствие, если модель не ответила: здороваемся и начинаем заявку. */
export function greetingFallback(lang: 'ru' | 'kk', missing: OrderField[]) {
  const parts = missing.slice(0, 1).map((f) => ASK[lang][f]);
  const list = parts.join(lang === 'kk' ? ' және ' : ' и ');
  return lang === 'kk'
    ? `Сәлеметсіз бе! Қалыңыз қалай? ${list ? `${list[0]!.toUpperCase()}${list.slice(1)}?` : ''}`.trim()
    : `Здравствуйте! Как ваши дела? ${list ? `Подскажите, пожалуйста, ${list}?` : ''}`.trim();
}

/** «Хорошо! Подскажите, пожалуйста: какой размер и в какой город доставить…» */
export function orderQuestion(order: Pick<OrderDraft, 'missing' | 'lang'>) {
  const parts = order.missing.map((f) => ASK[order.lang][f]);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} ${order.lang === 'kk' ? 'және' : 'и'} ${parts.at(-1)}` : parts[0] ?? '';
  return order.lang === 'kk' ? `Жақсы! Нақтылап жіберіңізші: ${list}?` : `Хорошо! Подскажите, пожалуйста, ${list}?`;
}

/** Клиенту перед передачей менеджеру. */
export function orderConfirmation(lang: 'ru' | 'kk') {
  return lang === 'kk'
    ? 'Керемет, тапсырысыңызды менеджерге беремін — ол бар-жоғын растап, төлем деректерін жібереді.'
    : 'Отлично, передаю заказ менеджеру — он подтвердит наличие и пришлёт данные для оплаты.';
}

/**
 * Провайдеры капризны к форме истории: Anthropic требует, чтобы диалог
 * начинался с user и роли чередовались. В переписке так бывает не всегда
 * (ассистент написал первым, клиент прислал три сообщения подряд), поэтому
 * ведущие ответы ассистента отбрасываем, а подряд идущие реплики одной
 * стороны склеиваем.
 */
export function normalizeHistory(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    const content = m.content.trim().slice(0, 4000);
    if (!content) continue;
    if (out.length === 0 && m.role !== 'user') continue;
    const prev = out.at(-1);
    if (prev && prev.role === m.role) prev.content += `\n${content}`;
    else out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content });
  }
  return out;
}

function parseAnswer(raw: string): { answer: string; confidence: number; needsHuman: boolean } {
  let cleaned = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  // Модель иногда добавляет фразу до или после JSON — берём сам объект.
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) cleaned = cleaned.slice(start, end + 1);

  try {
    const data = JSON.parse(cleaned) as { answer?: string; confidence?: number; needs_human?: boolean };
    return {
      answer: (data.answer ?? '').trim(),
      confidence: Math.max(0, Math.min(100, Number(data.confidence ?? 0))),
      needsHuman: Boolean(data.needs_human),
    };
  } catch {
    // Модель ответила не JSON — считаем это сбоем и зовём человека,
    // а не отправляем клиенту сырой текст неизвестного качества.
    return { answer: '', confidence: 0, needsHuman: true };
  }
}

/** Ответ не покупателю: спасибо, передадим руководству. */
export function partnerReply(lang: 'ru' | 'kk') {
  return lang === 'kk'
    ? 'Сәлеметсіз бе! Ұсынысыңызға рахмет — басшылыққа жеткіземін, сізбен байланысады.'
    : 'Здравствуйте! Спасибо за предложение — передам его руководству, с вами свяжутся.';
}
