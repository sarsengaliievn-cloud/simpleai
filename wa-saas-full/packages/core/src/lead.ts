/**
 * Заявка на покупку: бот готовит продажу — по ходу разговора собирает, что
 * клиент ищет, размер, город, имя, доставку/адрес и оплату. Помнит, что клиент уже
 * сказал (хранится в сделке), и спрашивает только недостающее, по порядку.
 * Всё собрано — менеджеру уходит готовая заявка.
 */
import type { Understanding } from './ai/understand.js';

export type LeadField = 'name' | 'want' | 'size' | 'city' | 'delivery' | 'address' | 'payment';
/** Пункты заявки и вопросы клиента, на которые у бота не было ответа (их закроет менеджер). */
export type Lead = Record<LeadField, string> & { questions: string };

/**
 * Порядок вопросов, как решил владелец: сначала что ищет (бот сразу
 * показывает модели), размер и город (есть ли что продать), потом имя,
 * получение и оплата — когда клиент уже увлёкся.
 */
export const LEAD_ORDER: LeadField[] = ['want', 'size', 'city', 'name', 'delivery', 'address', 'payment'];

export const emptyLead = (): Lead => ({ name: '', want: '', size: '', city: '', delivery: '', address: '', payment: '', questions: '' });

/** Из JSON сделки — только строки известных полей. */
export function toLead(raw: unknown): Lead {
  const lead = emptyLead();
  if (raw && typeof raw === 'object') {
    for (const f of LEAD_ORDER) {
      const v = (raw as Record<string, unknown>)[f];
      if (typeof v === 'string') lead[f] = v.trim().slice(0, 200);
    }
    const q = (raw as Record<string, unknown>).questions;
    if (typeof q === 'string') lead.questions = q.trim().slice(0, 600);
  }
  return lead;
}

/**
 * Вопрос, на который в базе нет ответа: бот говорит «уточнит менеджер» и
 * продолжает заявку, а вопрос попадает менеджеру вместе с ней.
 */
export function addQuestion(lead: Lead, question: string): Lead {
  const q = question.replace(/\s+/g, ' ').trim().slice(0, 160);
  if (!q) return lead;
  const list = lead.questions ? lead.questions.split(' | ') : [];
  if (list.includes(q)) return lead;
  return { ...lead, questions: [...list, q].slice(-4).join(' | ') };
}

/** Что из сообщения клиента идёт в заявку. */
export function leadFromUnderstanding(u: Understanding | null | undefined): Partial<Lead> {
  if (!u) return {};
  const size = u.size ? u.size.replace(',', '.').match(/\d{1,2}(?:\.5)?/)?.[0] ?? u.size : '';
  const want = u.article
    ? `арт. ${u.article}${u.model ? `, ${u.model}` : ''}`
    : u.model || [u.kind, u.season, u.color].filter(Boolean).join(', ');
  return { name: u.name ?? '', want, size, city: u.city, delivery: u.delivery, address: u.address ?? '', payment: u.payment };
}

/** Города Казахстана: ключ (первые буквы) → как писать. «Астанадан», «Алматыда» тоже узнаются. */
const KZ_CITIES: Array<[RegExp, string]> = [
  [/^(алмат|алма-?ат|almat)/, 'Алматы'], [/^(астан|нурсул|нұрсұл|astan)/, 'Астана'], [/^(шымке|чимке|shymk)/, 'Шымкент'],
  [/^(қараға|карага|караган)/, 'Караганда'], [/^(өскем|оскем|усть-?кам)/, 'Усть-Каменогорск'], [/^(ақтөб|актоб|актюб)/, 'Актобе'],
  [/^(атыра|atyra)/, 'Атырау'], [/^(ақтау|актау)/, 'Актау'], [/^павлод/, 'Павлодар'], [/^(семей(де|ден|ге)?$|семип)/, 'Семей'],
  [/^(тараз|жамбыл)/, 'Тараз'], [/^(қоста|коста)/, 'Костанай'], [/^(қызылор|кызылор)/, 'Кызылорда'], [/^(орал(да|дан|ға|га|дамын|данмын)?$|уральск)/, 'Уральск'],
  [/^(петропав|петербор)/, 'Петропавловск'], [/^(талды)/, 'Талдыкорган'], [/^(түркіс|туркес|туркис)/, 'Туркестан'],
  [/^(көкше|кокше|кокчет)/, 'Кокшетау'], [/^(жезқа|жезка)/, 'Жезказган'], [/^(екіба|экиба|екиба)/, 'Экибастуз'], [/^(теміртау|темиртау)/, 'Темиртау'],
  [/^(конаев|қонаев|капчаг|қапшағ)/, 'Конаев'], [/^(жаңаөз|жанаоз)/, 'Жанаозен'], [/^(балқаш|балхаш)/, 'Балхаш'],
];

/**
 * Размер и город прямо из текста — на случай, если разбор моделью их упустил
 * («37 размер», «Астанадан»). Размер — только рядом со словом «размер/өлшем»
 * или если сообщение — просто число обуви (19–48).
 */
export function leadFromText(text: string): Partial<Lead> {
  const t = text.toLowerCase().replace(/ё/g, 'е');
  const out: Partial<Lead> = {};
  const sized = t.match(/(\d{2}(?:[.,]5)?)\s*(?:-?\s*(?:размер|өлшем|олшем|р\.|разм))|(?:размер|өлшем|олшем)\w*\s*(\d{2}(?:[.,]5)?)/);
  const bare = t.trim().match(/^(\d{2}(?:[.,]5)?)$/);
  const num = sized?.[1] ?? sized?.[2] ?? bare?.[1];
  if (num && +num.replace(',', '.') >= 19 && +num.replace(',', '.') <= 48) out.size = num.replace(',', '.');
  for (const w of t.split(/[^\p{L}-]+/u)) {
    const city = KZ_CITIES.find(([re]) => re.test(w))?.[1];
    if (city) { out.city = city; break; }
  }
  return out;
}

/** Новое сказанное клиентом поверх старого; пустое старое не стирает. */
export function mergeLead(base: Lead, add: Partial<Lead>): Lead {
  const out = { ...base };
  for (const f of LEAD_ORDER) {
    const v = add[f]?.trim();
    if (v) out[f] = v.slice(0, 200);
  }
  return out;
}

/** Доставка в любом виде — значит, не самовывоз, даже если рядом слово «магазин». */
const DELIVERY = /доставк|курьер|почт|cdek|сдек|жеткіз|жеткиз|такси|автобус|отправ|жібер/i;
export const isPickup = (delivery: string) =>
  !DELIVERY.test(delivery) &&
  /самовывоз|заберу|сам(а)? (заберу|приду|приеду)|в магазин|из магазин|дүкен|магазин|өзім|барып ал|келіп ал|барам|барамын|келем|келемін|приду|приеду/i.test(delivery);

/** Магазины по городам (со склада) и способы оплаты (из базы знаний). */
export type LeadContext = {
  cities?: Array<{ city: string; key: string; shops: string[] }>;
  /** Фрагмент базы знаний о способах оплаты. */
  payments?: string;
  /** Ключ города: «Алматыда» → «алмат» (из каталога). */
  cityKey?: (city: string) => string;
};

const localShops = (lead: Lead, ctx?: LeadContext) =>
  lead.city && ctx?.cities?.length && ctx.cityKey ? ctx.cities.find((c) => c.key === ctx.cityKey!(lead.city)) ?? null : undefined;

/**
 * Что следует из города. В городе нет магазина — забрать негде: сразу
 * доставка, вопрос «доставка или магазин?» не задаём. Один магазин в городе
 * и клиент придёт сам — «какой магазин?» тоже не спрашиваем.
 */
export function applyShops(lead: Lead, ctx?: LeadContext): Lead {
  const local = localShops(lead, ctx);
  if (local === undefined) return lead;
  if (local === null) return lead.delivery ? lead : { ...lead, delivery: 'доставка (в городе нет магазина)' };
  if (isPickup(lead.delivery) && !lead.address && local.shops.length === 1) return { ...lead, address: local.shops[0]! };
  return lead;
}

/** Чего не хватает, по порядку. Адрес — для доставки; для самовывоза — в какой магазин. */
export function leadMissing(lead: Lead): LeadField[] {
  return LEAD_ORDER.filter((f) => {
    if (f === 'address') return !!lead.delivery && !lead.address;
    return !lead[f];
  });
}

export const leadStarted = (lead: Lead) => LEAD_ORDER.some((f) => !!lead[f]) || !!lead.questions;

const LABEL: Record<LeadField, string> = {
  name: 'имя',
  want: 'какую модель или что именно ищет',
  size: 'размер',
  city: 'город',
  delivery: 'доставка или самовывоз из магазина',
  address: 'адрес доставки',
  payment: 'как удобнее оплатить',
};

function fieldLabel(f: LeadField, lead: Lead, ctx?: LeadContext) {
  const local = localShops(lead, ctx);
  if (f === 'address' && isPickup(lead.delivery)) {
    return local?.shops.length ? `в какой магазин придёт: ${local.shops.join(' или ')}` : 'в какой магазин придёт';
  }
  if (f === 'delivery' && local?.shops.length) {
    return `доставка или заберёт сам в магазине (${local.city}: ${local.shops.join('; ')})`;
  }
  return LABEL[f];
}

/** Строки заявки — для менеджера и для карточки клиента. */
export function leadLines(lead: Lead): string[] {
  const rows: Array<[string, string]> = [
    ['Имя', lead.name],
    ['Что хочет', lead.want],
    ['Размер', lead.size],
    ['Город', lead.city],
    ['Получение', lead.delivery],
    [isPickup(lead.delivery) ? 'Магазин' : 'Адрес', lead.address],
    ['Оплата', lead.payment],
    ['Вопросы без ответа', lead.questions],
  ];
  return rows.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
}

/**
 * Подсказка модели: что уже известно и что спросить сейчас. Сначала ответ на
 * вопрос клиента, потом 1–2 следующих пункта — не анкета разом.
 */
/**
 * Какие пункты заявки бот уже спрашивал в своих последних сообщениях. Клиент
 * не ответил — не долбим тем же вопросом: спросим позже или другое.
 */
const ASKED: Array<[LeadField, RegExp]> = [
  ['want', /іздеп|ищете|какую модель|қандай модель|не керек|что ищ/i],
  ['size', /размер|өлшем/i],
  ['city', /қала|город/i],
  ['name', /атыңыз|зовут|ваше имя|есіміңіз/i],
  ['delivery', /жеткізу|доставк|дүкеннен|в магазине|самовывоз/i],
  ['address', /мекенжай|адрес/i],
  ['payment', /төле|оплат/i],
];
export function recentlyAsked(botMessages: string[]): LeadField[] {
  const text = botMessages.join('\n');
  return ASKED.filter(([, re]) => re.test(text)).map(([f]) => f);
}

/** Клиент сам задал вопрос (а не ответил на наш): «бар ма?», «қанша?», «есть?». */
export function isQuestion(text: string) {
  // «???» без слов — это не вопрос, а «вы меня слышите?»: менеджером не отвечаем.
  if (!/\p{L}/u.test(text)) return false;
  const t = ` ${text.toLowerCase().replace(/ё/g, 'е')} `;
  return /\?/.test(t) ||
    /[\s,.](ма|ме|ба|бе|па|пе|бар ?ма|барма|бар ?ма екен|қанша|канша|қандай|кандай|қайда|кайда|қашан|кашан|неше|қалай|калай|сколько|есть ли|есть|какие|какой|какая|где|когда|можно|почему|зачем|как)[\s,.!]/.test(t);
}

/** Чего не хватает и о чём спросить сейчас: без только что спрошенного, 1–2 пункта. */
export function leadAsks(lead: Lead, opts: { skip?: LeadField[]; max?: number } = {}) {
  const missing = leadMissing(lead);
  const fresh = missing.filter((f) => !(opts.skip ?? []).includes(f));
  return fresh.slice(0, opts.max ?? 2);
}

export function leadNote(lead: Lead, ctx?: LeadContext, opts: { skip?: LeadField[]; max?: number } = {}) {
  const missing = leadMissing(lead);
  if (!missing.length) return '';
  const known = leadLines(lead);
  const asks = leadAsks(lead, opts);
  const ask = asks.map((f) => fieldLabel(f, lead, ctx));
  const local = localShops(lead, ctx);
  const shops = ctx?.cities?.length
    ? `Магазины есть только в городах: ${ctx.cities.map((c) => `${c.city} (${c.shops.join('; ')})`).join(', ')}. Забрать самому можно только там, в других городах — только доставка.`
    : '';
  return [
    '(Подготовка продажи. ГЛАВНОЕ — ответить на то, что клиент спросил: прямо, по делу, как живой продавец. Если клиент описал, что ищет, или спросил «бар ма» — покажи 2–3 подходящие модели со склада с ценой и ссылкой (склада нет — ссылку на каталог). Если клиент просто ответил на твой вопрос (назвал размер, город, имя) — коротко поблагодари и продолжай. Не пиши «менеджер ответит», если ответ есть в базе знаний или на складе.',
    known.length ? `Уже известно — не переспрашивай: ${known.join('; ')}.` : '',
    ask.length
      ? `В конце можно спросить для заказа: ${ask.join(' и ')}. Не больше этого, без анкеты и без предложения брони.`
      : 'Вопросов для заказа в этом сообщении не задавай — клиент их только что видел.',
    'Если клиент уже ответил на какой-то вопрос раньше в переписке — не спрашивай снова. Не повторяй одну и ту же фразу из сообщения в сообщение.',
    shops,
    local === null ? `В городе клиента (${lead.city}) магазина нет — не предлагай забрать в магазине.` : '',
    asks.includes('payment')
      ? ctx?.payments
        ? `Способы оплаты называй только эти, из базы знаний: «${ctx.payments}». Никаких других (наличные и т.п.) не предлагай.`
        : 'Способов оплаты в базе знаний нет — не перечисляй варианты, просто спроси, как клиенту удобнее оплатить.'
      : '',
    ')',
  ].filter(Boolean).join(' ');
}
