import { createHash, timingSafeEqual } from 'node:crypto';
import { prisma, forCompany } from '@wa/db';
import {
  applyShopOrder, parseShopOrder, type ApplyResult,
  applyShopSale, parseShopSale, type SaleResult,
  parseReviewRequest, sendReviewRequest, reviewReport, sendErrorText, type ReviewSendResult,
  complaintReport, parseShopMessage, sendShopMessage, type ShopMessageResult,
} from '@wa/core';

export const dynamic = 'force-dynamic';

/**
 * Интернет-заказы из склада SHOQAI.
 *
 *   POST /api/webhooks/sklad
 *   Authorization: Bearer <ключ из «Настроек → Склад»>
 *   { "orders": [ { id, number, phone, clientName, status, items:[{name,size,qty,sum}],
 *                   total, source, sellerName, city, carrier, track, trackUrl, createdAt, shippedAt } ],
 *     "sales":  [ { id, receipt, phone, clientName, status, items, total, storeName, sellerName, createdAt } ],
 *     "reviews":[ { id, phone, name, template, values:{имя,магазин,товар,ссылка}, link, store } ],
 *     "messages":[ { id, phone, text, complaintId, values:{имя,решение} } ] }
 *
 * messages — Сенім: решение по обращению (обмен, возврат…) клиенту.
 * Обращения склад забирает GET ?what=complaints&days=14.
 *
 * reviews — агент «Отзывы»: через час после покупки склад просит написать
 * клиенту шаблоном со своего номера. Ответы клиента склад забирает GET
 * ?what=reviews&days=7 (жалобы — задачей отделу лояльности).
 *
 * Ключ определяет компанию: в базе лежит только его SHA-256. Без ключа —
 * 401, сессии и куки здесь не нужны (склад стучится с сервера).
 * GET с тем же ключом — проверка связи из склада.
 */
const MAX_ORDERS = 200;

async function companyByKey(request: Request) {
  const auth = request.headers.get('authorization') ?? '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (key.length < 20 || key.length > 200) return null;
  const hash = createHash('sha256').update(key).digest('hex');
  const company = await prisma.company.findFirst({ where: { orderHookHash: hash }, select: { id: true, name: true, orderHookHash: true, orderStageMap: true, orderNotify: true } });
  // Сравнение без утечки по времени — на случай, если индекс вернёт что-то похожее.
  if (!company?.orderHookHash || !timingSafeEqual(Buffer.from(company.orderHookHash), Buffer.from(hash))) return null;
  return company;
}

export async function GET(request: Request) {
  const company = await companyByKey(request);
  if (!company) return Response.json({ ok: false, error: 'Неверный ключ' }, { status: 401 });
  const db = forCompany(prisma, company.id);
  const url = new URL(request.url);
  // ?what=unanswered&minutes=15 — клиенты, которым никто не ответил: склад
  // ставит по ним задачу управляющему с номерами
  if (url.searchParams.get('what') === 'complaints') {
    const days = Math.min(60, Math.max(1, Number(url.searchParams.get('days')) || 14));
    const site = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://app.saudabot.kz').replace(/\/$/, '');
    const complaints = (await complaintReport(db, days)).map((c) => ({ ...c, url: `${site}/conversations?id=${c.conversationId}` }));
    return Response.json({ ok: true, days, complaints });
  }
  if (url.searchParams.get('what') === 'reviews') {
    const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days')) || 7));
    const site = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://app.saudabot.kz').replace(/\/$/, '');
    const reviews = (await reviewReport(db, days)).map((r) => ({ ...r, url: `${site}/conversations?id=${r.conversationId}` }));
    return Response.json({ ok: true, days, reviews });
  }
  if (url.searchParams.get('what') === 'unanswered') {
    const minutes = Math.min(720, Math.max(5, Number(url.searchParams.get('minutes')) || 15));
    return Response.json({ ok: true, minutes, unanswered: await unanswered(db, minutes) });
  }
  const [orders, linked] = await Promise.all([db.shopOrder.count(), db.shopOrder.count({ where: { customerId: { not: null } } })]);
  return Response.json({ ok: true, company: company.name, orders, linked });
}

/**
 * Диалоги, где последнее слово за клиентом дольше N минут (за сутки).
 * Неважно, кто должен был ответить — бот или менеджер: клиент ждёт.
 */
async function unanswered(db: ReturnType<typeof forCompany>, minutes: number) {
  const now = Date.now();
  const convs = await db.conversation.findMany({
    where: { status: 'OPEN', lastMessageAt: { lte: new Date(now - minutes * 60_000), gte: new Date(now - 24 * 3_600_000) } },
    orderBy: { lastMessageAt: 'asc' },
    take: 60,
    include: { customer: true, assignee: true, messages: { orderBy: { createdAt: 'desc' }, take: 1 } },
  });
  const site = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://app.saudabot.kz').replace(/\/$/, '');
  return convs
    .filter((c) => c.messages[0]?.direction === 'INBOUND')
    .map((c) => ({
      conversationId: c.id,
      phone: c.customer.waId,
      name: c.customer.name ?? '',
      minutes: Math.floor((now - c.lastMessageAt.getTime()) / 60_000),
      assignee: c.assignee ? c.assignee.firstName : '',
      mode: c.mode,
      last: (c.messages[0]?.text ?? '').slice(0, 120),
      url: `${site}/conversations?id=${c.id}`,
    }));
}

export async function POST(request: Request) {
  const company = await companyByKey(request);
  if (!company) return Response.json({ ok: false, error: 'Неверный ключ' }, { status: 401 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: 'Некорректный JSON' }, { status: 400 });
  }
  const raw = (body as { orders?: unknown; order?: unknown; sales?: unknown; reviews?: unknown; messages?: unknown }) ?? {};
  const list = Array.isArray(raw.orders) ? raw.orders : raw.order ? [raw.order] : [];
  const saleList = Array.isArray(raw.sales) ? raw.sales : [];
  const reviewList = Array.isArray(raw.reviews) ? raw.reviews : [];
  const messageList = Array.isArray(raw.messages) ? raw.messages.slice(0, 50) : [];
  if (!list.length && !saleList.length && !reviewList.length && !messageList.length) return Response.json({ ok: false, error: 'Нет заказов' }, { status: 400 });
  if (list.length > MAX_ORDERS || saleList.length > MAX_ORDERS || reviewList.length > MAX_ORDERS) {
    return Response.json({ ok: false, error: `Не больше ${MAX_ORDERS} за раз` }, { status: 413 });
  }

  const db = forCompany(prisma, company.id);
  const results: ApplyResult[] = [];
  const errors: string[] = [];
  for (const item of list) {
    const parsed = parseShopOrder(item);
    if (typeof parsed === 'string') { errors.push(parsed); continue; }
    try {
      // Смена статуса — клиенту сообщение (тексты и шаблоны — «Настройки → Склад»).
      results.push(await applyShopOrder(db, parsed, company.orderStageMap, company.orderNotify));
    } catch (e) {
      console.error('[sklad] заказ', parsed.id, e);
      errors.push(`заказ ${parsed.number ?? parsed.id}: ${(e as Error).message.slice(0, 160)}`);
    }
  }
  // Продажи на кассе: покупатель оставил телефон — отмечаем покупку у клиента из WhatsApp.
  const sales: SaleResult[] = [];
  for (const item of saleList) {
    const parsed = parseShopSale(item);
    if (typeof parsed === 'string') { errors.push(parsed); continue; }
    try {
      sales.push(await applyShopSale(db, parsed, company.orderStageMap));
    } catch (e) {
      console.error('[sklad] продажа', parsed.id, e);
      errors.push(`продажа ${parsed.receipt ?? parsed.id}: ${(e as Error).message.slice(0, 160)}`);
    }
  }
  // Просьбы об отзыве: шаблон со своего номера.
  const reviews: ReviewSendResult[] = [];
  for (const item of reviewList) {
    const parsed = parseReviewRequest(item);
    if (typeof parsed === 'string') { errors.push(parsed); continue; }
    try {
      reviews.push(await sendReviewRequest(db, parsed));
    } catch (e) {
      console.error('[sklad] отзыв', parsed.id, e);
      reviews.push({ id: parsed.id, sent: false, reason: sendErrorText(e) });
    }
  }
  // Сенім: решение по обращению — клиенту.
  const messages: ShopMessageResult[] = [];
  for (const item of messageList) {
    const parsed = parseShopMessage(item);
    if (typeof parsed === 'string') { errors.push(parsed); continue; }
    try {
      messages.push(await sendShopMessage(db, parsed));
    } catch (e) {
      console.error('[sklad] сообщение', parsed.id, e);
      messages.push({ id: parsed.id, sent: false, reason: sendErrorText(e) });
    }
  }
  await prisma.company.update({ where: { id: company.id }, data: { orderHookAt: new Date() } });
  return Response.json({
    ok: errors.length === 0,
    saved: results.length,
    linked: results.filter((r) => r.linked).length,
    results,
    sales,
    reviews,
    messages,
    errors: errors.slice(0, 20),
  });
}
