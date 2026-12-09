/**
 * Сенім — отдел лояльности склада SHOQAI.
 *
 * Клиент пишет в любой диалог «подошва отклеилась», «хочу вернуть»,
 * «ақау бар» — бот не продаёт дальше, а:
 *   1. просит описать, что случилось, прислать фото и сказать, чего
 *      клиент хочет (обмен, возврат денег, ремонт);
 *   2. переводит диалог на менеджера;
 *   3. помечает сообщения обращения — склад забирает их (GET
 *      ?what=complaints), сам находит покупку по телефону и ставит задачу
 *      «Обращение №…».
 * Решение (обмен, возврат…) склад присылает обратно — клиенту уходит
 * сообщение (POST messages), обращение закрывается.
 */
import type { TenantClient } from '@wa/db';
import { phoneKey } from './shop-orders.js';
import { sendWhatsAppTemplate, sendWhatsAppText } from './whatsapp-send.js';
import { renderTemplate, NAME_VARIABLE } from './templates.js';

const DAY = 86_400_000;
/** Сколько после начала обращения сообщения клиента считаются его частью. */
export const COMPLAINT_WINDOW_MS = 7 * DAY;
/** Покупка не раньше стольких дней — тогда «обмен», «малы» тоже жалоба, а не вопрос перед покупкой. */
const BOUGHT_WITHIN_DAYS = 180;

/** Явная жалоба — неважно, есть ли покупка у нас в базе. */
const STRONG = [
  /брак/i,
  /отклеил|отклеен|порвал|порван|треснул|лопнул|разошл|разош[её]л|протёр|протер|облез|промока|сломал|оторвал|отвалил|отпал[аи]?(?![а-яёәғқңөұүһі])|полинял|деформир|расклеил/i,
  /вернуть деньги|возврат денег|верните деньги|деньги назад|хочу (сделать )?возврат|хочу вернуть/i,
  /жалоб|претензи|обманул|некачеств|ужасное качество|плохое качество|качество (ужас|плох|отвратит)/i,
  /ақау|жыртыл|сынып|желім|сапасыз|ақшамды қайтар|ақшаны қайтар|қайтарғым келеді|алдадыңыз|алдап/i,
  // по-казахски часто пишут без казахских букв: «сапасы оте нашар», «суык откизеди»
  /сапа[а-яёәғқңөұүһі]*[^.!?\n]{0,25}(нашар|жаман|төмен|томен)|(нашар|жаман)[^.!?\n]{0,15}сапа/i,
  /суық\s*өткіз|суык\s*откиз|жаурат|су\s*(өткіз|откиз|кіре|кире)|ажырап|желімі|желими|тесіл|тесил|табаны\s*(түс|тус|кет)|акау|жыртыл|сынып қалды|сынып калды/i,
];
/** Похоже на жалобу, если клиент уже покупал: иначе это вопрос перед покупкой. */
const MEDIUM = [
  /обмен|обменя|поменять размер|заменить/i,
  /не подош|малы(?![а-яёәғқңөұүһі])|малова|велик[иа](?![а-яёәғқңөұүһі])|великоват|жм[уё]т|натира|давят|неудобн/i,
  /вернуть|возврат|верну(?![а-яёәғқңөұүһі])/i,
  /айырбаст|ауыстыр|қайтар|кішкентай|үлкен болып|қысады/i,
];
/** Вопросы «а если не подойдёт?» до покупки — не жалоба. */
const ASKING = /^(а )?(если|можно ли|есть ли|как (у вас )?(с )?(обмен|возврат)|будет ли)(?![а-яёәғқңөұүһі])|если не подойд|если что(?![а-яёәғқңөұүһі])/i;

export type ComplaintSignal = 'strong' | 'medium' | null;

/** Признак жалобы в тексте клиента. */
export function complaintSignal(text: string | null | undefined): ComplaintSignal {
  const t = String(text ?? '').trim();
  if (t.length < 3) return null;
  if (STRONG.some((r) => r.test(t))) return 'strong';
  if (ASKING.test(t)) return null;
  if (MEDIUM.some((r) => r.test(t))) return 'medium';
  return null;
}

/** Покупал ли клиент недавно — в магазине или интернет-заказом (данные склада). */
async function boughtRecently(db: TenantClient, customerId: string, phone: string) {
  const since = new Date(Date.now() - BOUGHT_WITHIN_DAYS * DAY);
  const key = phoneKey(phone);
  const [sale, order] = await Promise.all([
    db.shopSale.findFirst({ where: { OR: [{ customerId }, ...(key ? [{ phoneKey: key }] : [])], soldAt: { gte: since }, status: 'completed' }, select: { id: true } }),
    db.shopOrder.findFirst({ where: { OR: [{ customerId }, ...(key ? [{ phoneKey: key }] : [])], orderedAt: { gte: since }, status: { in: ['shipped', 'completed'] } }, select: { id: true } }),
  ]);
  return !!(sale || order);
}

/** Открытое обращение в диалоге: начало за последние 7 дней и решения по нему ещё не было. */
export async function openComplaint(db: TenantClient, conversationId: string, at: Date) {
  const start = await db.message.findFirst({
    where: {
      conversationId, direction: 'INBOUND', createdAt: { gte: new Date(at.getTime() - COMPLAINT_WINDOW_MS), lte: at },
      metadata: { path: ['complaintStart'], equals: true },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, createdAt: true },
  });
  if (!start) return null;
  const closed = await db.message.findFirst({
    where: { conversationId, direction: 'OUTBOUND', createdAt: { gt: start.createdAt }, metadata: { path: ['complaintDecision'], equals: start.id } },
    select: { id: true },
  });
  return closed ? null : { complaintId: start.id, startedAt: start.createdAt };
}

async function mergeMeta(db: TenantClient, messageId: string, add: Record<string, unknown>) {
  const row = await db.message.findFirst({ where: { id: messageId }, select: { metadata: true } });
  const prev = row?.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata) ? (row.metadata as Record<string, unknown>) : {};
  await db.message.updateMany({ where: { id: messageId }, data: { metadata: { ...prev, ...add } as never } });
}

/** Сообщение клиента — часть уже открытого обращения (подробности, фото). */
export async function tagComplaintFollowUp(db: TenantClient, messageId: string, complaintId: string) {
  await mergeMeta(db, messageId, { complaint: complaintId });
}

export const COMPLAINT_ASK =
  'Кешіріңіз, бұл жағдайға шынымен өкінеміз. Көмектесу үшін жазыңызшы:\n' +
  '1) не болды және қашан байқадыңыз;\n2) мүмкін болса — 1–3 фото;\n3) не қалайсыз: айырбастау, ақшаны қайтару немесе жөндеу.\n' +
  'Сапа бөлімі (Сенім) сізбен жақын арада хабарласады.\n\n' +
  'Простите, нам очень жаль. Чтобы помочь быстрее, напишите, пожалуйста:\n' +
  '1) что случилось и когда заметили;\n2) если можно — 1–3 фото;\n3) что вы хотите: обмен, возврат денег или ремонт.\n' +
  'Отдел качества (Сенім) скоро с вами свяжется.';

/**
 * Начать обращение по этому сообщению: пометка, вопрос клиенту,
 * диалог менеджеру. canReply=false — бот выключен или ведёт менеджер:
 * только пометка и системная заметка.
 */
export async function startComplaint(
  db: TenantClient,
  input: { conversationId: string; messageId: string; source: 'chat' | 'review'; reviewId?: string; canReply: boolean; ask?: boolean },
) {
  await mergeMeta(db, input.messageId, {
    complaint: input.messageId, complaintStart: true, complaintSource: input.source, ...(input.reviewId ? { reviewId: input.reviewId } : {}),
  });
  const conversation = await db.conversation.findFirst({ where: { id: input.conversationId }, include: { customer: true } });
  if (!conversation) return;
  const now = new Date();
  if (input.canReply && input.ask !== false && conversation.phoneNumberId) {
    try {
      const sent = await sendWhatsAppText(db, { phoneNumberRowId: conversation.phoneNumberId, to: conversation.customer.waId, text: COMPLAINT_ASK, retries: 1 });
      await db.message.create({
        data: {
          conversationId: conversation.id, direction: 'OUTBOUND', authorType: 'AI', type: 'TEXT', text: COMPLAINT_ASK,
          providerMessageId: sent.providerMessageId, status: 'SENT', sentAt: now, metadata: { complaintAsk: input.messageId },
        } as never,
      });
    } catch (error) {
      console.error('[complaint] вопрос клиенту не ушёл:', (error as Error).message);
    }
  }
  await db.conversation.updateMany({ where: { id: conversation.id }, data: { mode: 'HUMAN', lastMessageAt: now } });
  await db.message.create({
    data: {
      conversationId: conversation.id, direction: 'OUTBOUND', authorType: 'SYSTEM', status: 'SENT', sentAt: now,
      text: 'Обращение (брак / возврат / обмен). Склад ставит задачу отделу лояльности Сенім; ассистент в этом диалоге больше не отвечает.',
    } as never,
  });
}

/**
 * Разбор входящего вне просьбы об отзыве: продолжение обращения или новая
 * жалоба. handled=true — обычному ассистенту отвечать не нужно.
 */
export async function handleComplaintInbound(
  db: TenantClient,
  input: { conversationId: string; customerId: string; phone: string; messageId: string; text: string | null; type: string; at: Date; canReply: boolean },
): Promise<{ handled: boolean; started?: boolean }> {
  const open = await openComplaint(db, input.conversationId, input.at);
  if (open && open.complaintId !== input.messageId) {
    await tagComplaintFollowUp(db, input.messageId, open.complaintId);
    return { handled: true };
  }
  if (input.type !== 'TEXT') return { handled: false };
  const signal = complaintSignal(input.text);
  if (!signal) return { handled: false };
  if (signal === 'medium' && !(await boughtRecently(db, input.customerId, input.phone))) return { handled: false };
  await startComplaint(db, { conversationId: input.conversationId, messageId: input.messageId, source: 'chat', canReply: input.canReply });
  return { handled: true, started: true };
}

/* ── Отчёт для склада ── */

export type ComplaintReport = {
  complaintId: string;
  source: 'chat' | 'review';
  reviewId: string | null;
  phone: string;
  name: string;
  startedAt: Date;
  messages: Array<{ at: Date; text: string; type: string }>;
  photos: number;
  conversationId: string;
  decision: { at: Date; text: string } | null;
};

export async function complaintReport(db: TenantClient, days: number): Promise<ComplaintReport[]> {
  const from = new Date(Date.now() - Math.min(60, Math.max(1, days)) * DAY);
  const starts = await db.message.findMany({
    where: { direction: 'INBOUND', createdAt: { gte: from }, metadata: { path: ['complaintStart'], equals: true } },
    orderBy: { createdAt: 'desc' },
    take: 300,
    select: { id: true, createdAt: true, metadata: true, conversationId: true, conversation: { select: { customer: { select: { waId: true, name: true } } } } },
  });
  if (!starts.length) return [];
  const convIds = [...new Set(starts.map((s) => s.conversationId))];
  const [parts, decisions] = await Promise.all([
    db.message.findMany({
      where: { direction: 'INBOUND', conversationId: { in: convIds }, createdAt: { gte: from }, metadata: { path: ['complaint'], string_starts_with: '' } },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true, text: true, type: true, metadata: true },
    }),
    db.message.findMany({
      where: { direction: 'OUTBOUND', conversationId: { in: convIds }, createdAt: { gte: from }, metadata: { path: ['complaintDecision'], string_starts_with: '' } },
      select: { createdAt: true, text: true, metadata: true },
    }),
  ]);
  const meta = (m: { metadata: unknown }) => (m.metadata ?? {}) as Record<string, unknown>;
  return starts.map((s) => {
    const mine = parts.filter((p) => meta(p).complaint === s.id);
    const dec = decisions.find((d) => meta(d).complaintDecision === s.id);
    return {
      complaintId: s.id,
      source: meta(s).complaintSource === 'review' ? 'review' : 'chat',
      reviewId: typeof meta(s).reviewId === 'string' ? (meta(s).reviewId as string) : null,
      phone: s.conversation.customer.waId,
      name: s.conversation.customer.name ?? '',
      startedAt: s.createdAt,
      messages: mine.slice(0, 20).map((m) => ({ at: m.createdAt, text: (m.text ?? '').slice(0, 1000), type: m.type })),
      photos: mine.filter((m) => m.type === 'IMAGE' || m.type === 'VIDEO').length,
      conversationId: s.conversationId,
      decision: dec ? { at: dec.createdAt, text: (dec.text ?? '').slice(0, 500) } : null,
    };
  });
}

/* ── Сообщение клиенту от склада (решение по обращению) ── */

export type ShopMessage = { id: string; phone: string; text: string; complaintId: string | null; values: Record<string, string> };

const s = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function parseShopMessage(raw: unknown): ShopMessage | string {
  if (!raw || typeof raw !== 'object') return 'сообщение: не объект';
  const o = raw as Record<string, unknown>;
  const id = s(o.id, 120);
  if (!id) return 'сообщение: нет id';
  const phone = s(o.phone, 40);
  if (!phoneKey(phone)) return `сообщение ${id}: нет телефона`;
  const text = s(o.text, 1500);
  if (!text) return `сообщение ${id}: пустой текст`;
  const values: Record<string, string> = {};
  if (o.values && typeof o.values === 'object') {
    for (const [k, v] of Object.entries(o.values as Record<string, unknown>).slice(0, 10)) {
      const val = s(v, 300);
      if (val) values[k.trim().toLowerCase()] = val;
    }
  }
  return { id, phone, text, complaintId: s(o.complaintId, 120) || null, values };
}

export type ShopMessageResult = { id: string; sent: boolean; skipped?: boolean; via?: 'text' | 'template'; reason?: string };

/**
 * Написать клиенту от имени склада. Окно 24 часа открыто — текстом;
 * закрыто — шаблоном, в названии которого «Обращение» (поля {имя}, {решение}).
 */
export async function sendShopMessage(db: TenantClient, input: ShopMessage): Promise<ShopMessageResult> {
  const done = await db.message.findFirst({ where: { metadata: { path: ['shopMessageId'], equals: input.id } }, select: { id: true } });
  if (done) return { id: input.id, sent: true, skipped: true };
  const key = phoneKey(input.phone);
  const conversation = await db.conversation.findFirst({
    where: { customer: { waId: { endsWith: key } }, phoneNumber: { status: { not: 'DISCONNECTED' } } },
    orderBy: { lastMessageAt: 'desc' },
    include: { customer: true, phoneNumber: true },
  });
  if (!conversation?.phoneNumber) return { id: input.id, sent: false, reason: 'с клиентом нет переписки в WhatsApp' };
  const now = new Date();
  const meta = { shopMessageId: input.id, ...(input.complaintId ? { complaintDecision: input.complaintId } : {}) };
  const windowOpen = !!conversation.windowExpiresAt && conversation.windowExpiresAt.getTime() > Date.now() + 60_000;
  if (windowOpen) {
    const sent = await sendWhatsAppText(db, { phoneNumberRowId: conversation.phoneNumber.id, to: conversation.customer.waId, text: input.text, retries: 1 });
    await db.message.create({
      data: {
        conversationId: conversation.id, direction: 'OUTBOUND', authorType: 'AI', type: 'TEXT', text: input.text,
        providerMessageId: sent.providerMessageId, status: 'SENT', sentAt: now, metadata: meta,
      } as never,
    });
    await db.conversation.updateMany({ where: { id: conversation.id }, data: { lastMessageAt: now } });
    return { id: input.id, sent: true, via: 'text' };
  }
  const template = (await db.messageTemplate.findMany({ where: { status: 'APPROVED', accountId: conversation.phoneNumber.accountId }, orderBy: { updatedAt: 'desc' } }))
    .find((t) => /обращени|өтініш/i.test(t.title));
  if (!template) {
    return { id: input.id, sent: false, reason: 'клиент молчит больше суток, а шаблона «Обращение» в SaudaBot нет — напишите клиенту сами или создайте шаблон' };
  }
  const first = (conversation.customer.name ?? '').trim().split(/\s+/)[0] ?? '';
  const variables = template.variables.map((label) => {
    const k = label.trim().toLowerCase();
    const v = k === NAME_VARIABLE ? input.values[k] || first || 'уважаемый клиент' : input.values[k] ?? (k === 'решение' ? input.text : '');
    return (v || '—').replace(/[\n\t]+/g, ' ').slice(0, 300);
  });
  const sent = await sendWhatsAppTemplate(db, {
    phoneNumberRowId: conversation.phoneNumber.id, to: conversation.customer.waId, templateName: template.name, languageCode: template.language, variables,
  });
  await db.message.create({
    data: {
      conversationId: conversation.id, direction: 'OUTBOUND', authorType: 'AI', type: 'TEMPLATE', text: renderTemplate(template.body, variables),
      providerMessageId: sent.providerMessageId, status: 'SENT', sentAt: now, metadata: { ...meta, template: template.name },
    } as never,
  });
  await db.conversation.updateMany({ where: { id: conversation.id }, data: { lastMessageAt: now } });
  return { id: input.id, sent: true, via: 'template' };
}
