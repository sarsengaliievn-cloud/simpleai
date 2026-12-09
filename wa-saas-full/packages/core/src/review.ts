/**
 * Агент «Отзывы» склада SHOQAI.
 *
 * Через час после покупки склад присылает сюда «попроси отзыв»: имя,
 * магазин, что купил, ссылку на 2ГИС магазина. Мы отправляем клиенту
 * одобренный шаблон со своего номера — сообщение ложится в обычный диалог,
 * и ответ клиента приходит сюда же.
 *
 * Ответ на просьбу об отзыве (в течение REPLY_WINDOW):
 *   • доволен — бот благодарит и ещё раз даёт ссылку на 2ГИС;
 *   • жалоба (брак, возврат, «не понравилось») — бот извиняется, просит
 *     подробности и фото, диалог переходит менеджеру; склад забирает
 *     жалобу и ставит задачу отделу лояльности (Сенім);
 *   • другое (вопрос о товаре и т. п.) — отвечает обычный ассистент.
 * Сделку в воронке такой ответ не заводит: это не новый покупатель.
 */
import type { TenantClient } from '@wa/db';
import { phoneKey } from './shop-orders.js';
import { sendWhatsAppTemplate, sendWhatsAppText } from './whatsapp-send.js';
import { renderTemplate, NAME_VARIABLE } from './templates.js';

const DAY = 86_400_000;
/** Сколько после просьбы ответ клиента считается ответом на неё. */
export const REPLY_WINDOW_MS = 3 * DAY;

export type ReviewRequest = {
  id: string;
  phone: string;
  name: string | null;
  /** Название шаблона в «Шаблонах» SaudaBot (или имя в Meta). Пусто — шаблон, в названии которого есть «отзыв». */
  template: string | null;
  /** Значения полей шаблона по названию: имя, магазин, товар, ссылка. */
  values: Record<string, string>;
  link: string | null;
  store: string | null;
};

const str = (v: unknown, max = 200) => {
  const s = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
  return s ? s.slice(0, max) : null;
};

/** Проверка того, что прислал склад. Возвращает просьбу или текст ошибки. */
export function parseReviewRequest(raw: unknown): ReviewRequest | string {
  if (!raw || typeof raw !== 'object') return 'отзыв: не объект';
  const o = raw as Record<string, unknown>;
  const id = str(o.id, 120);
  if (!id) return 'отзыв: нет id';
  const phone = str(o.phone, 40);
  if (!phone || !phoneKey(phone)) return `отзыв ${id}: нет телефона`;
  const values: Record<string, string> = {};
  const rawValues = o.values && typeof o.values === 'object' ? (o.values as Record<string, unknown>) : {};
  for (const [k, v] of Object.entries(rawValues).slice(0, 12)) {
    const val = str(v, 300);
    if (val) values[k.trim().toLowerCase()] = val;
  }
  const link = str(o.link, 300);
  if (link && !/^https:\/\//i.test(link)) return `отзыв ${id}: ссылка должна начинаться с https://`;
  if (link && !values['ссылка']) values['ссылка'] = link;
  return { id, phone, name: str(o.name, 120), template: str(o.template, 120), values, link, store: str(o.store, 160) };
}

export type ReviewSendResult = { id: string; sent: boolean; skipped?: boolean; reason?: string; conversationId?: string };

/** Номер E.164 без «+» для WhatsApp: 8 701… и 701… → 7701… */
function toWaId(phone: string) {
  const key = phoneKey(phone);
  return key ? `7${key}` : '';
}

/** Одобренный шаблон для отзыва: по названию/имени, иначе тот, где в названии «отзыв». */
async function reviewTemplate(db: TenantClient, wanted: string | null) {
  const approved = await db.messageTemplate.findMany({ where: { status: 'APPROVED' }, orderBy: { updatedAt: 'desc' } });
  const w = (wanted ?? '').trim().toLowerCase();
  if (w) {
    const exact = approved.find((t) => t.name.toLowerCase() === w || t.title.trim().toLowerCase() === w);
    if (exact) return { template: exact };
  }
  const byTitle = approved.find((t) => /отзыв|пікір/i.test(t.title));
  if (byTitle) return { template: byTitle };
  const all = await db.messageTemplate.findMany({ where: w ? { OR: [{ name: w }, { title: { equals: w, mode: 'insensitive' } }] } : { title: { contains: 'тзыв' } }, take: 1 });
  if (all[0]) return { reason: `шаблон «${all[0].title}» ещё не одобрен Meta (статус ${all[0].status})` };
  return { reason: 'в SaudaBot нет шаблона для отзыва — создайте его в «Шаблонах», в названии слово «Отзыв»' };
}

/**
 * Отправить просьбу об отзыве. Повторная отправка того же id ничего не
 * делает (склад может прислать её ещё раз после сбоя связи).
 */
export async function sendReviewRequest(db: TenantClient, input: ReviewRequest): Promise<ReviewSendResult> {
  const done = await db.message.findFirst({ where: { metadata: { path: ['reviewId'], equals: input.id } }, select: { conversationId: true } });
  if (done) return { id: input.id, sent: true, skipped: true, conversationId: done.conversationId };

  const waId = toWaId(input.phone);
  if (!waId) return { id: input.id, sent: false, reason: 'неверный телефон' };

  const picked = await reviewTemplate(db, input.template);
  if (!picked.template) return { id: input.id, sent: false, reason: picked.reason };
  const template = picked.template;

  const number = await db.whatsAppPhoneNumber.findFirst({
    where: { accountId: template.accountId, status: { not: 'DISCONNECTED' } },
    orderBy: { updatedAt: 'desc' },
  });
  if (!number) return { id: input.id, sent: false, reason: 'номер WhatsApp, для которого создан шаблон, отключён' };

  // Клиент: тот, кто уже писал с этим номером, иначе новый.
  const key = phoneKey(input.phone);
  let customer = await db.customer.findFirst({ where: { waId: { endsWith: key } }, orderBy: { lastContactAt: 'desc' } });
  if (!customer) {
    await db.customer.createMany({
      data: [{ waId, phone: `+${waId}`, name: input.name, firstContactAt: new Date(), lastContactAt: new Date() }] as never,
      skipDuplicates: true,
    });
    customer = await db.customer.findFirst({ where: { waId } });
    if (!customer) return { id: input.id, sent: false, reason: 'не удалось создать клиента' };
  } else if (!customer.name && input.name) {
    await db.customer.updateMany({ where: { id: customer.id }, data: { name: input.name } });
  }

  const name = (customer.name || input.name || '').trim().split(/\s+/)[0] ?? '';
  const variables = template.variables.map((label) => {
    const k = label.trim().toLowerCase();
    const v = k === NAME_VARIABLE ? input.values[k] || name || 'уважаемый клиент' : input.values[k] ?? '';
    return (v || '—').replace(/[\n\t]+/g, ' ').slice(0, 300);
  });

  let conversation = await db.conversation.findFirst({ where: { customerId: customer.id }, orderBy: { lastMessageAt: 'desc' } });
  if (!conversation) {
    conversation = await db.conversation.create({ data: { customerId: customer.id, phoneNumberId: number.id } as never });
  }

  const sent = await sendWhatsAppTemplate(db, {
    phoneNumberRowId: number.id, to: customer.waId, templateName: template.name, languageCode: template.language, variables,
  });
  const now = new Date();
  await db.message.create({
    data: {
      conversationId: conversation.id, direction: 'OUTBOUND', authorType: 'AI', type: 'TEMPLATE',
      text: renderTemplate(template.body, variables), providerMessageId: sent.providerMessageId, status: 'SENT', sentAt: now,
      metadata: { reviewId: input.id, reviewLink: input.link ?? input.values['ссылка'] ?? null, reviewStore: input.store, template: template.name, templateTitle: template.title },
    } as never,
  });
  // Закрытый диалог не открываем: откроется сам, если клиент ответит.
  await db.conversation.updateMany({ where: { id: conversation.id }, data: { lastMessageAt: now, phoneNumberId: number.id } });
  return { id: input.id, sent: true, conversationId: conversation.id };
}

/* ── Ответ клиента ── */

export type ReviewVerdict = 'good' | 'bad' | 'other';

const BAD = [
  /брак/i, /порвал|протёр|протер|треснул|лопнул|отклеил|отпал|разошл|облез|промока|скрип|натира|жм[уё]т|малы|велик[иа]/i,
  /возвра|верн(уть|у|ите)|обмен/i, /не понрав|не устро|не подош|не хорош|не очень|разочар|плох|ужас|кошмар|обман|некачеств|не тот|не та |не то /i,
  /проблем|жалоб|претенз|недовол/i,
  /ақау|жаман|ұнамады|қайтар|айырбаст|сапасыз|жыртыл|алдады|нашар|мәселе/i,
  /👎|😡|😠|🤬/,
];
const GOOD = [
  /спасиб|благодар|отличн|понрав|супер|класс|кайф|прекрасн|замечат|хорош|доволь|всё ок|все ок|рекоменд|лучш|норм/i,
  /рахмет|рақмет|жақсы|ұнады|керемет|тамаша|өте жақсы|сапалы/i,
  /👍|❤️|😍|🔥|🥰|😊|🙏/,
];

/** Ответ на просьбу об отзыве: доволен, жалоба или что-то другое (вопрос). */
export function classifyReviewReply(text: string | null | undefined): ReviewVerdict {
  const t = String(text ?? '').trim();
  if (!t) return 'other';
  // Кнопки шаблона (если они есть): «Всё отлично» / «Проблема».
  if (/^(бәрі жақсы|всё отлично|все отлично)/i.test(t)) return 'good';
  if (/^(мәселе бар|проблема)/i.test(t)) return 'bad';
  // «Не плохо», «без проблем» — это не жалоба.
  const soft = t.replace(/не\s+плох\w*|без\s+проблем\w*|никаких\s+проблем\w*/gi, ' ');
  if (BAD.some((r) => r.test(soft))) return 'bad';
  if (GOOD.some((r) => r.test(t))) return 'good';
  return 'other';
}

/** Последняя просьба об отзыве в этом диалоге, если клиент отвечает на неё. */
export async function reviewContext(db: TenantClient, conversationId: string, at: Date) {
  const request = await db.message.findFirst({
    where: {
      conversationId, direction: 'OUTBOUND', createdAt: { gte: new Date(at.getTime() - REPLY_WINDOW_MS), lte: at },
      metadata: { path: ['reviewId'], string_starts_with: '' },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, createdAt: true, metadata: true },
  });
  if (!request) return null;
  // Между просьбой и этим сообщением кто-то уже писал клиенту не про отзыв
  // (менеджер, бот о другом) — это уже другой разговор.
  const other = await db.message.findFirst({
    where: {
      conversationId, direction: 'OUTBOUND', authorType: { in: ['MANAGER'] }, createdAt: { gt: request.createdAt, lte: at },
    },
    select: { id: true },
  });
  if (other) return null;
  const meta = (request.metadata ?? {}) as Record<string, unknown>;
  // Уже ответил раньше? Тогда это продолжение (подробности жалобы, фото).
  const prior = await db.message.findFirst({
    where: { conversationId, direction: 'INBOUND', createdAt: { gt: request.createdAt, lt: at }, metadata: { path: ['reviewVerdict'], string_starts_with: '' } },
    orderBy: { createdAt: 'asc' },
    select: { metadata: true },
  });
  const priorVerdict = prior ? ((prior.metadata ?? {}) as Record<string, unknown>).reviewVerdict as ReviewVerdict : null;
  return {
    reviewId: String(meta.reviewId),
    link: typeof meta.reviewLink === 'string' ? meta.reviewLink : null,
    requestedAt: request.createdAt,
    priorVerdict,
  };
}

const GOOD_REPLY = (link: string | null) =>
  `Рахмет! Сізге ұнағанына қуаныштымыз 🙌${link ? ` 2ГИС-те бірер сөз қалдырсаңыз, бізге үлкен көмек: ${link}` : ''}\n\n` +
  `Спасибо! Очень рады, что вам понравилось 🙌${link ? ` Будем благодарны за пару слов в 2ГИС: ${link}` : ''}`;
const BAD_REPLY =
  'Кешіріңіз, бұл бізге өте маңызды. Не болғанын толығырақ жазып, мүмкін болса фото жіберіңізші — сапа бөліміне береміз, сізбен жақын арада хабарласады.\n\n' +
  'Простите, нам очень жаль. Опишите, пожалуйста, подробнее, что случилось, и по возможности пришлите фото — передадим в отдел качества, с вами скоро свяжутся.';

/**
 * Разобрать ответ клиента на просьбу об отзыве. Возвращает вердикт и
 * handled=true, если бот ответил сам и обычному ассистенту отвечать не надо.
 */
export async function handleReviewReply(
  db: TenantClient,
  input: {
    conversationId: string; messageId: string; text: string | null; type: string; at: Date;
    ctx: NonNullable<Awaited<ReturnType<typeof reviewContext>>>; canReply: boolean;
  },
): Promise<{ verdict: ReviewVerdict; handled: boolean }> {
  const { ctx } = input;
  // Подробности после жалобы (текст, фото) — тоже часть жалобы, бот молчит: ведёт менеджер.
  const followUp = ctx.priorVerdict === 'bad';
  const verdict: ReviewVerdict = followUp ? 'bad' : input.type !== 'TEXT' ? 'other' : classifyReviewReply(input.text);

  // К метке добавляем, а не заменяем: у фото там id вложения.
  const row = await db.message.findFirst({ where: { id: input.messageId }, select: { metadata: true } });
  const prev = row?.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata) ? (row.metadata as Record<string, unknown>) : {};
  await db.message.updateMany({
    where: { id: input.messageId },
    data: { metadata: { ...prev, reviewReplyTo: ctx.reviewId, reviewVerdict: verdict, ...(followUp ? { reviewFollowUp: true } : {}) } as never },
  });
  if (followUp) return { verdict, handled: true };
  if (verdict === 'other' || ctx.priorVerdict) return { verdict, handled: false };

  const conversation = await db.conversation.findFirst({ where: { id: input.conversationId }, include: { customer: true } });
  if (!conversation?.phoneNumberId) return { verdict, handled: false };
  const now = new Date();

  if (input.canReply) {
    const text = verdict === 'good' ? GOOD_REPLY(ctx.link) : BAD_REPLY;
    try {
      const sent = await sendWhatsAppText(db, { phoneNumberRowId: conversation.phoneNumberId, to: conversation.customer.waId, text, retries: 1 });
      await db.message.create({
        data: {
          conversationId: conversation.id, direction: 'OUTBOUND', authorType: 'AI', type: 'TEXT', text,
          providerMessageId: sent.providerMessageId, status: 'SENT', sentAt: now, metadata: { reviewAnswer: ctx.reviewId, reviewVerdict: verdict },
        } as never,
      });
    } catch (error) {
      console.error('[review] ответ клиенту не ушёл:', (error as Error).message);
    }
  }

  if (verdict === 'bad') {
    // Жалобу ведёт человек: бот в этом диалоге больше не отвечает.
    await db.conversation.updateMany({ where: { id: conversation.id }, data: { mode: 'HUMAN' } });
    await db.message.create({
      data: {
        conversationId: conversation.id, direction: 'OUTBOUND', authorType: 'SYSTEM', status: 'SENT', sentAt: now,
        text: 'Жалоба после покупки (ответ на просьбу об отзыве). Склад передал её в отдел лояльности — ассистент в этом диалоге больше не отвечает.',
      } as never,
    });
  }
  await db.conversation.updateMany({ where: { id: conversation.id }, data: { lastMessageAt: now } });
  return { verdict, handled: true };
}

/* ── Отчёт для склада ── */

export type ReviewReport = {
  reviewId: string;
  phone: string;
  name: string;
  sentAt: Date;
  status: string;
  error: string | null;
  verdict: ReviewVerdict | null;
  replies: Array<{ at: Date; text: string; type: string }>;
  conversationId: string;
};

/** Просьбы об отзыве за последние days дней и ответы на них — склад забирает раз в 10 минут. */
export async function reviewReport(db: TenantClient, days: number): Promise<ReviewReport[]> {
  const from = new Date(Date.now() - Math.min(30, Math.max(1, days)) * DAY);
  const requests = await db.message.findMany({
    where: { direction: 'OUTBOUND', createdAt: { gte: from }, metadata: { path: ['reviewId'], string_starts_with: '' } },
    orderBy: { createdAt: 'desc' },
    take: 500,
    select: { createdAt: true, status: true, errorCode: true, metadata: true, conversationId: true, conversation: { select: { customer: { select: { waId: true, name: true } } } } },
  });
  if (!requests.length) return [];
  const replies = await db.message.findMany({
    where: {
      direction: 'INBOUND', createdAt: { gte: from }, conversationId: { in: [...new Set(requests.map((r) => r.conversationId))] },
      metadata: { path: ['reviewReplyTo'], string_starts_with: '' },
    },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true, text: true, type: true, metadata: true },
  });
  return requests.map((r) => {
    const id = String(((r.metadata ?? {}) as Record<string, unknown>).reviewId);
    const mine = replies.filter((m) => ((m.metadata ?? {}) as Record<string, unknown>).reviewReplyTo === id);
    const verdicts = mine.map((m) => ((m.metadata ?? {}) as Record<string, unknown>).reviewVerdict as ReviewVerdict);
    const verdict: ReviewVerdict | null = verdicts.includes('bad') ? 'bad' : verdicts.includes('good') ? 'good' : verdicts.length ? 'other' : null;
    return {
      reviewId: id,
      phone: r.conversation.customer.waId,
      name: r.conversation.customer.name ?? '',
      sentAt: r.createdAt,
      status: r.status,
      error: r.errorCode,
      verdict,
      replies: mine.slice(0, 15).map((m) => ({ at: m.createdAt, text: (m.text ?? '').slice(0, 1000), type: m.type })),
      conversationId: r.conversationId,
    };
  });
}
