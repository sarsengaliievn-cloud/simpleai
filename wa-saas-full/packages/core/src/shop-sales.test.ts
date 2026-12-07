import { describe, it, expect, vi, beforeEach } from 'vitest';

const moves: any[] = [];
vi.mock('./crm.js', async (orig) => ({
  ...(await orig<typeof import('./crm.js')>()),
  moveDeal: async (_db: unknown, a: any) => { moves.push(a); },
}));

import { parseShopSale, applyShopSale, whatsappSales } from './shop-sales.js';

const DAY = 86_400_000;
const now = new Date('2026-12-07T09:00:00Z');
const ago = (d: number) => new Date(now.getTime() - d * DAY);

/* База в памяти: клиенты, диалоги, сообщения, сделки, этапы, продажи, заказы. */
function fakeDb() {
  const t: Record<string, any[]> = {
    customer: [
      { id: 'c1', waId: '77011234567', name: 'Айгерим', lastContactAt: now },
      { id: 'c2', waId: '77779990011', name: null, lastContactAt: now },
    ],
    conversation: [{ id: 'v1', customerId: 'c1' }, { id: 'v2', customerId: 'c2' }],
    message: [
      { id: 'm1', conversationId: 'v1', direction: 'INBOUND', createdAt: ago(3) },
      { id: 'm2', conversationId: 'v2', direction: 'INBOUND', createdAt: ago(200) },
    ],
    deal: [{ id: 'd1', customerId: 'c1', archivedAt: null, createdAt: ago(3), stageId: 's-shop', amount: null, product: null }],
    pipelineStage: [
      { id: 's-new', name: 'Новый', kind: 'NEW', position: 0 },
      { id: 's-shop', name: 'Придет в магазин', kind: 'WORK', position: 1 },
      { id: 's-sale', name: 'Продажа', kind: 'WON', position: 2 },
      { id: 's-lost', name: 'Нету ответа', kind: 'LOST', position: 3 },
    ],
    shopSale: [], shopOrder: [], dealEvent: [],
  };
  let n = 0;
  const within = (v: any, x: any) => (v.gte === undefined || x >= v.gte) && (v.lte === undefined || x <= v.lte) && (v.lt === undefined || x < v.lt);
  const conv = (id: string) => t.conversation!.find((c) => c.id === id);
  const match = (name: string, row: any, where: any = {}): boolean => Object.entries(where).every(([k, v]: [string, any]) => {
    if (k === 'conversation') {
      const c = conv(row.conversationId);
      return v.customerId?.in ? v.customerId.in.includes(c.customerId) : c.customerId === v.customerId;
    }
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('endsWith' in v) return String(row[k]).endsWith(v.endsWith);
      if ('in' in v) return v.in.includes(row[k]);
      return within(v, row[k]);
    }
    return v === null ? row[k] == null : row[k] === v;
  });
  const model = (name: string) => ({
    findFirst: async (a: any = {}) => {
      let rows = t[name]!.filter((x) => match(name, x, a.where));
      if (a.orderBy?.createdAt === 'desc') rows = [...rows].sort((x, y) => y.createdAt - x.createdAt);
      const r = rows[0];
      if (!r) return null;
      if (a.include?.stage) return { ...r, stage: t.pipelineStage!.find((s) => s.id === r.stageId) };
      if (a.select?.conversationId) return { createdAt: r.createdAt, conversationId: r.conversationId };
      return { ...r };
    },
    findMany: async (a: any = {}) => t[name]!.filter((x) => match(name, x, a.where)).map((x) =>
      name === 'message' ? { ...x, conversation: { customerId: conv(x.conversationId).customerId } } : { ...x }),
    create: async (a: any) => { const r = { id: `${name}-${++n}`, ...a.data }; t[name]!.push(r); return r; },
    updateMany: async (a: any) => {
      const rows = t[name]!.filter((x) => match(name, x, a.where));
      rows.forEach((x) => Object.assign(x, a.data));
      return { count: rows.length };
    },
  });
  return { db: Object.fromEntries(Object.keys(t).map((k) => [k, model(k)])) as never, t };
}

beforeEach(() => { moves.length = 0; });

const sale = (o: Record<string, unknown> = {}) => parseShopSale({
  id: 'sale1', receipt: 'ЧК-AL-00123', phone: '+7 701 123 45 67', clientName: 'Айгерим', total: 38900,
  storeName: 'Алматы, Розыбакиева 208', sellerName: 'Дана', createdAt: now.getTime(),
  items: [{ name: 'Сапоги Снежана', size: '37', qty: 1, sum: 38900 }], ...o,
}) as Exclude<ReturnType<typeof parseShopSale>, string>;

describe('продажа в магазине', () => {
  it('без телефона — ошибка, телефон в любом виде', () => {
    expect(parseShopSale({ id: 'x', phone: '' })).toMatch(/нет телефона/);
    expect(sale({ phone: '8 (701) 123-45-67' }).phone).toBe('8 (701) 123-45-67');
  });

  it('писала в WhatsApp 3 дня назад, пришла и купила — сделка «Продажа», в истории чек', async () => {
    const { db, t } = fakeDb();
    const r = await applyShopSale(db, sale());
    expect(r).toMatchObject({ linked: true, fromWhatsApp: true, dealId: 'd1', stage: 'Продажа' });
    expect(moves[0]).toMatchObject({ dealId: 'd1', stageId: 's-sale', aiReason: 'купил в магазине' });
    expect(t.deal![0]).toMatchObject({ amount: 38900, product: 'Сапоги Снежана, р. 37' });
    expect(t.dealEvent![0].text).toBe('Магазин: купил (чек ЧК-AL-00123) — Сапоги Снежана, р. 37 — 38 900 ₸ · Алматы, Розыбакиева 208, продавец Дана. Сделка → «Продажа»');
    expect(t.shopSale![0]).toMatchObject({ customerId: 'c1', dealId: 'd1', phoneKey: '7011234567' });
  });

  it('тот же чек пришёл ещё раз — сделку второй раз не трогаем', async () => {
    const { db, t } = fakeDb();
    await applyShopSale(db, sale());
    await applyShopSale(db, sale());
    expect(moves).toHaveLength(1);
    expect(t.dealEvent).toHaveLength(1);
    expect(t.shopSale).toHaveLength(1);
  });

  it('писал полгода назад — клиент найден, но это не продажа из WhatsApp', async () => {
    const { db } = fakeDb();
    const r = await applyShopSale(db, sale({ id: 's2', phone: '87779990011' }));
    expect(r).toMatchObject({ linked: true, fromWhatsApp: false });
    expect(moves).toHaveLength(0);
  });

  it('в WhatsApp не писал — просто сохраняем', async () => {
    const { db, t } = fakeDb();
    const r = await applyShopSale(db, sale({ id: 's3', phone: '+7 705 000 00 00' }));
    expect(r.linked).toBe(false);
    expect(t.shopSale).toHaveLength(1);
  });

  it('сделка в «Нету ответа» — купил же: возвращаем в «Продажа»', async () => {
    const { db, t } = fakeDb();
    t.deal![0].stageId = 's-lost';
    await applyShopSale(db, sale());
    expect(moves[0]?.stageId).toBe('s-sale');
  });
});

describe('аналитика: написали в WhatsApp → купили', () => {
  it('интернет-заказ и покупка в магазине, окно 30 дней, по магазинам', async () => {
    const { db, t } = fakeDb();
    t.shopSale!.push(
      { id: 'x1', receipt: 'ЧК-1', customerId: 'c1', total: 38900, soldAt: ago(1), storeName: 'Алматы, Розыбакиева 208', status: 'completed' },
      { id: 'x2', receipt: 'ЧК-2', customerId: 'c2', total: 28900, soldAt: ago(1), storeName: 'Астана', status: 'completed' },
      { id: 'x3', receipt: 'ЧК-3', customerId: null, total: 30000, soldAt: ago(1), storeName: 'Астана', status: 'completed' },
    );
    t.shopOrder!.push({ id: 'o1', number: '148', customerId: 'c1', total: 65000, orderedAt: ago(2), status: 'paid', city: 'Шымкент' });
    const r = await whatsappSales(db, ago(7), now);
    expect(r.offline).toEqual({ count: 1, buyers: 1, revenue: 38900 });
    expect(r.online).toEqual({ count: 1, buyers: 1, revenue: 65000 });
    expect(r.buyers).toBe(1);
    expect(r.offlineAll).toEqual({ count: 3, revenue: 97800 });
    expect(r.byStore).toEqual([{ store: 'Алматы, Розыбакиева 208', count: 1, revenue: 38900 }]);
    expect(r.rows.map((x) => `${x.kind}:${x.days}`)).toEqual(['offline:2', 'online:1']);
    expect(r.rows[0]!.conversationId).toBe('v1');
  });
});
