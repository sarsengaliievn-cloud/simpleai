/**
 * Продажи на кассе магазина → SaudaBot. Покупатель оставил телефон на
 * кассе — по нему находим клиента, который писал нам в WhatsApp.
 *
 * Писал в течение 30 дней до покупки — это продажа из WhatsApp: сделка
 * клиента переходит на «Продажа», в истории — чек, магазин, сумма. Так
 * видно, сколько людей написали, потом пришли в магазин и купили.
 */
import type { TenantClient } from '@wa/db';
import { CrmError, formatMoney, moveDeal } from './crm.js';
import { phoneKey, itemsText, resolveStageMap, type ShopItem } from './shop-orders.js';

/** Писал в WhatsApp не раньше, чем за столько дней до покупки, — покупка «из WhatsApp». */
export const WA_WINDOW_DAYS = 30;
const DAY = 86_400_000;

export type ShopSaleInput = {
  id: string;
  receipt: string | null;
  phone: string;
  clientName: string | null;
  status: 'completed' | 'returned';
  items: ShopItem[];
  total: number;
  storeName: string | null;
  sellerName: string | null;
  soldAt: Date;
};

const str = (v: unknown, max = 200) => {
  const s = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
  return s ? s.slice(0, max) : null;
};
const int = (v: unknown) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 && n < 1_000_000_000 ? n : 0;
};

/** Проверка того, что прислал склад. Возвращает продажу или текст ошибки. */
export function parseShopSale(raw: unknown): ShopSaleInput | string {
  if (!raw || typeof raw !== 'object') return 'продажа не объект';
  const o = raw as Record<string, unknown>;
  const id = str(o.id, 120);
  if (!id) return 'нет id продажи';
  const phone = str(o.phone, 40);
  if (!phone || !phoneKey(phone)) return `продажа ${id}: нет телефона`;
  const at = new Date(typeof o.createdAt === 'number' ? o.createdAt : String(o.createdAt ?? ''));
  const items = (Array.isArray(o.items) ? o.items : []).slice(0, 50).map((x) => {
    const i = (x ?? {}) as Record<string, unknown>;
    return { name: str(i.name, 160) ?? 'Товар', size: str(i.size, 20) ?? '', qty: Math.max(1, int(i.qty) || 1), sum: int(i.sum) };
  });
  return {
    id, phone, items,
    receipt: str(o.receipt, 60),
    clientName: str(o.clientName, 120),
    status: o.status === 'returned' ? 'returned' : 'completed',
    total: int(o.total),
    storeName: str(o.storeName, 160),
    sellerName: str(o.sellerName, 120),
    soldAt: Number.isNaN(at.getTime()) ? new Date() : at,
  };
}

/** Последнее сообщение клиента в WhatsApp в окне до покупки, или null. */
async function contactBefore(db: TenantClient, customerId: string, at: Date) {
  return db.message.findFirst({
    where: {
      direction: 'INBOUND',
      createdAt: { gte: new Date(at.getTime() - WA_WINDOW_DAYS * DAY), lte: at },
      conversation: { customerId },
    },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, conversationId: true },
  });
}

export type SaleResult = { id: string; linked: boolean; fromWhatsApp?: boolean; customerId?: string; dealId?: string; stage?: string };

/**
 * Сохранить продажу; клиент из WhatsApp — отметить покупку в его сделке и
 * перевести сделку на «Продажа» (только вперёд; из «Отказа» — тоже: купил же).
 */
export async function applyShopSale(db: TenantClient, input: ShopSaleInput, stageMap?: unknown): Promise<SaleResult> {
  const key = phoneKey(input.phone);
  const customer = key
    ? await db.customer.findFirst({ where: { waId: { endsWith: key } }, orderBy: { lastContactAt: 'desc' } })
    : null;
  const existing = await db.shopSale.findFirst({ where: { externalId: input.id } });
  const data = {
    receipt: input.receipt, phone: input.phone, phoneKey: key, clientName: input.clientName,
    customerId: customer?.id ?? existing?.customerId ?? null, status: input.status, items: input.items as never,
    total: input.total, storeName: input.storeName, sellerName: input.sellerName, soldAt: input.soldAt,
  };
  if (existing) await db.shopSale.updateMany({ where: { id: existing.id }, data });
  else await db.shopSale.create({ data: { externalId: input.id, ...data } as never });
  if (!customer) return { id: input.id, linked: false };

  if (!customer.name && input.clientName) {
    await db.customer.updateMany({ where: { id: customer.id }, data: { name: input.clientName } });
  }
  // Повторная отправка той же продажи (поменяли телефон, вернули) — сделку не трогаем второй раз.
  if (existing?.dealId || input.status !== 'completed') return { id: input.id, linked: true, customerId: customer.id };

  const contact = await contactBefore(db, customer.id, input.soldAt);
  if (!contact) return { id: input.id, linked: true, fromWhatsApp: false, customerId: customer.id };

  const deal = await db.deal.findFirst({
    where: { customerId: customer.id, archivedAt: null, createdAt: { lte: input.soldAt } },
    orderBy: { createdAt: 'desc' },
    include: { stage: true },
  });
  if (!deal) return { id: input.id, linked: true, fromWhatsApp: true, customerId: customer.id };

  const what = itemsText(input.items);
  const where = [input.storeName, input.sellerName ? `продавец ${input.sellerName}` : ''].filter(Boolean).join(', ');
  await db.shopSale.updateMany({ where: { externalId: input.id }, data: { dealId: deal.id } });
  await db.deal.updateMany({
    where: { id: deal.id },
    data: {
      ...(!deal.amount && input.total ? { amount: input.total } : {}),
      ...(!deal.product && what ? { product: what } : {}),
    },
  });

  // «Продажа» — по названию этапа; нет такого — этап для «выкуплен» из настроек склада.
  const stages = await db.pipelineStage.findMany({ orderBy: { position: 'asc' } });
  const target = stages.find((s) => /продаж/i.test(s.name)) ?? stages.find((s) => s.id === resolveStageMap(stages, stageMap).completed);
  let moved: string | undefined;
  const ahead = target && deal.stage.kind !== 'WON' && (deal.stage.kind === 'LOST' || deal.stage.position < target.position);
  if (target && ahead) {
    try {
      await moveDeal(db, { dealId: deal.id, stageId: target.id, aiReason: 'купил в магазине' });
      moved = target.name;
    } catch (e) {
      if (!(e instanceof CrmError)) throw e;
    }
  }
  await db.dealEvent.create({
    data: {
      dealId: deal.id, type: 'note',
      text: `Магазин: купил${input.receipt ? ` (чек ${input.receipt})` : ''}${what ? ` — ${what}` : ''} — ${formatMoney(input.total)}` +
        (where ? ` · ${where}` : '') + (moved ? `. Сделка → «${moved}»` : ''),
    } as never,
  });
  return { id: input.id, linked: true, fromWhatsApp: true, customerId: customer.id, dealId: deal.id, stage: moved };
}

/* ── Аналитика: из тех, кто писал в WhatsApp, — кто купил и где ── */

export type WaPurchase = {
  kind: 'online' | 'offline';
  id: string;
  customerId: string;
  customerName: string;
  conversationId: string;
  at: Date;
  total: number;
  label: string;
  store: string | null;
  /** Дней от первого сообщения (в окне 30 дней) до покупки. */
  days: number;
};
type Side = { count: number; buyers: number; revenue: number };
export type WaSalesReport = {
  online: Side;
  offline: Side;
  buyers: number;
  revenue: number;
  /** Средние дни от первого сообщения до покупки. */
  avgDays: number | null;
  /** Все продажи в магазинах с телефоном и все интернет-заказы за период — для доли WhatsApp. */
  offlineAll: { count: number; revenue: number };
  onlineAll: { count: number; revenue: number };
  byStore: Array<{ store: string; count: number; revenue: number }>;
  rows: WaPurchase[];
};

const PAID = ['paid', 'assembled', 'shipped', 'completed'];

export async function whatsappSales(db: TenantClient, from: Date, to: Date): Promise<WaSalesReport> {
  const [orders, sales] = await Promise.all([
    db.shopOrder.findMany({
      where: { orderedAt: { gte: from, lt: to }, status: { in: PAID } },
      select: { id: true, number: true, customerId: true, total: true, orderedAt: true, city: true },
    }),
    db.shopSale.findMany({
      where: { soldAt: { gte: from, lt: to }, status: 'completed' },
      select: { id: true, receipt: true, customerId: true, total: true, soldAt: true, storeName: true },
    }),
  ]);
  const ids = [...new Set([...orders, ...sales].map((x) => x.customerId).filter((x): x is string => !!x))];

  // Сообщения клиентов в окне: от «за 30 дней до начала периода» до конца.
  const msgs = new Map<string, Array<{ at: number; conv: string }>>();
  for (let i = 0; i < ids.length; i += 500) {
    const rows = await db.message.findMany({
      where: { direction: 'INBOUND', createdAt: { gte: new Date(from.getTime() - WA_WINDOW_DAYS * DAY), lt: to }, conversation: { customerId: { in: ids.slice(i, i + 500) } } },
      select: { createdAt: true, conversationId: true, conversation: { select: { customerId: true } } },
      orderBy: { createdAt: 'asc' },
      take: 100_000,
    });
    for (const m of rows) {
      const list = msgs.get(m.conversation.customerId) ?? [];
      list.push({ at: m.createdAt.getTime(), conv: m.conversationId });
      msgs.set(m.conversation.customerId, list);
    }
  }
  const names = new Map(
    (ids.length ? await db.customer.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, waId: true } }) : [])
      .map((c) => [c.id, c.name?.trim() || `+${c.waId}`]),
  );

  const rows: WaPurchase[] = [];
  const attribute = (kind: WaPurchase['kind'], p: { id: string; customerId: string | null; total: number; at: Date; label: string; store: string | null }) => {
    if (!p.customerId) return;
    const t = p.at.getTime();
    const first = (msgs.get(p.customerId) ?? []).find((m) => m.at <= t && m.at >= t - WA_WINDOW_DAYS * DAY);
    if (!first) return;
    rows.push({
      kind, id: p.id, customerId: p.customerId, customerName: names.get(p.customerId) ?? 'Клиент', conversationId: first.conv,
      at: p.at, total: p.total, label: p.label, store: p.store, days: Math.round(((t - first.at) / DAY) * 10) / 10,
    });
  };
  for (const o of orders) attribute('online', { id: o.id, customerId: o.customerId, total: o.total, at: o.orderedAt, label: o.number ? `Заказ №${o.number}` : 'Интернет-заказ', store: o.city });
  for (const s of sales) attribute('offline', { id: s.id, customerId: s.customerId, total: s.total, at: s.soldAt, label: s.receipt ? `Чек ${s.receipt}` : 'Покупка в магазине', store: s.storeName });

  const side = (kind: WaPurchase['kind']): Side => {
    const list = rows.filter((r) => r.kind === kind);
    return { count: list.length, buyers: new Set(list.map((r) => r.customerId)).size, revenue: list.reduce((s, r) => s + r.total, 0) };
  };
  const byStoreMap = new Map<string, { store: string; count: number; revenue: number }>();
  for (const r of rows.filter((x) => x.kind === 'offline')) {
    const k = r.store || 'Магазин';
    const e = byStoreMap.get(k) ?? { store: k, count: 0, revenue: 0 };
    e.count += 1;
    e.revenue += r.total;
    byStoreMap.set(k, e);
  }
  rows.sort((a, b) => b.at.getTime() - a.at.getTime());
  return {
    online: side('online'),
    offline: side('offline'),
    buyers: new Set(rows.map((r) => r.customerId)).size,
    revenue: rows.reduce((s, r) => s + r.total, 0),
    avgDays: rows.length ? Math.round((rows.reduce((s, r) => s + r.days, 0) / rows.length) * 10) / 10 : null,
    offlineAll: { count: sales.length, revenue: sales.reduce((s, x) => s + x.total, 0) },
    onlineAll: { count: orders.length, revenue: orders.reduce((s, x) => s + x.total, 0) },
    byStore: [...byStoreMap.values()].sort((a, b) => b.revenue - a.revenue),
    rows,
  };
}
