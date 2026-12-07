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
export function leadNote(lead: Lead, ctx?: LeadContext) {
  const missing = leadMissing(lead);
  if (!missing.length) return '';
  const known = leadLines(lead);
  const asks = missing.slice(0, 2);
  const ask = asks.map((f) => fieldLabel(f, lead, ctx));
  const local = localShops(lead, ctx);
  const shops = ctx?.cities?.length
    ? `Магазины есть только в городах: ${ctx.cities.map((c) => `${c.city} (${c.shops.join('; ')})`).join(', ')}. Забрать самому можно только там, в других городах — только доставка.`
    : '';
  return [
    '(Подготовка продажи. Сначала коротко и по сути ответь на вопрос клиента — 1–2 предложения, без лишнего. Если клиент описал, что ищет, или спросил «бар ма» — сначала покажи 2–3 подходящие модели со склада с ценой и ссылкой (склада нет — ссылку на каталог), потом вопросы. Если клиент просто ответил на твой вопрос (назвал имя, размер, город) — коротко поблагодари; это не повод звать менеджера.',
    known.length ? `Уже известно — не переспрашивай: ${known.join('; ')}.` : '',
    `Затем спроси, чего не хватает для заказа: ${ask.join(' и ')}. Не больше этих пунктов, без анкеты и без предложения брони.`,
    'Если клиент уже ответил на какой-то из этих вопросов раньше в переписке — не спрашивай снова, переходи к следующему.',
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
