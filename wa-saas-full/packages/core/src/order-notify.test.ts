import { describe, it, expect, vi, beforeEach } from 'vitest';

const sent: { text: any[]; template: any[] } = { text: [], template: [] };
vi.mock('./whatsapp-send.js', () => ({
  sendWhatsAppText: async (_db: unknown, a: any) => { sent.text.push(a); return { providerMessageId: `wamid.t${sent.text.length}` }; },
  sendWhatsAppTemplate: async (_db: unknown, a: any) => { sent.template.push(a); return { providerMessageId: `wamid.p${sent.template.length}` }; },
  sendErrorText: (e: unknown) => String((e as Error).message),
}));

import { renderOrderMessage, orderValues, statusToNotify, normalizeOrderNotify, sendOrderStatus, DEFAULT_ORDER_NOTIFY } from './order-notify.js';
import { applyShopOrder, type ShopOrderInput } from './shop-orders.js';

const order = (o: Partial<ShopOrderInput> = {}): ShopOrderInput => ({
  id: 'o1', number: '148', phone: '+7 701 123 45 67', clientName: 'Айгерим Сапарова', status: 'shipped',
  items: [{ name: 'Ботинки Арктика', size: '38', qty: 1, sum: 38900 }], total: 38900, source: 'WhatsApp', sellerName: 'Дана',
  city: 'Астана', carrier: 'Казпочта', track: 'RR123KZ', trackUrl: null, orderedAt: new Date(), shippedAt: new Date(), ...o,
});
const settings = normalizeOrderNotify(null);

describe('текст сообщения', () => {
  it('отправлен: служба и трек есть, ссылки нет — строки «Отследить» нет', () => {
    const t = renderOrderMessage(DEFAULT_ORDER_NOTIFY.shipped.ru, orderValues(order(), 'Айгерим'));
    expect(t).toBe('Айгерим, заказ №148 отправлен 🚚\nДоставка: Казпочта\nТрек-номер: RR123KZ\nСпасибо, что выбрали нас!');
  });
  it('курьер без трека, без имени и номера — без пустых мест, с заглавной буквы', () => {
    const t = renderOrderMessage(DEFAULT_ORDER_NOTIFY.shipped.kk, orderValues(order({ number: null, clientName: null, carrier: 'курьер', track: null }), null));
    expect(t).toBe('Тапсырысыңыз жіберілді 🚚\nЖеткізу: курьер\nБізді таңдағаныңызға рахмет!');
  });
  it('оплачен: товары с размером, имя — только первое слово', () => {
    const t = renderOrderMessage(DEFAULT_ORDER_NOTIFY.paid.ru, orderValues(order({ status: 'paid' }), null));
    expect(t).toBe('Айгерим, оплату получили, спасибо! 🙏\nЗаказ №148 собираем: Ботинки Арктика, р. 38.\nКак отправим — пришлём трек-номер.');
  });
  it('незнакомая подстановка остаётся как есть', () => {
    expect(renderOrderMessage('Код: {скидка}', orderValues(order(), null))).toBe('Код: {скидка}');
  });
});

describe('когда писать', () => {
  const now = new Date('2026-12-06T10:00:00Z');
  const o = (status: ShopOrderInput['status'], hoursAgo = 1) => ({ status, orderedAt: new Date(now.getTime() - hoursAgo * 3_600_000), shippedAt: null });
  it('смена статуса вперёд — пишем', () => {
    expect(statusToNotify({ status: 'draft', notified: [] }, o('paid'), settings, now)).toBe('paid');
    expect(statusToNotify({ status: 'paid', notified: ['paid'] }, o('shipped'), settings, now)).toBe('shipped');
  });
  it('тот же статус повторно, назад, уже писали — молчим', () => {
    expect(statusToNotify({ status: 'paid', notified: ['paid'] }, o('paid'), settings, now)).toBeNull();
    expect(statusToNotify({ status: 'shipped', notified: ['shipped'] }, o('assembled'), settings, now)).toBeNull();
    expect(statusToNotify({ status: 'draft', notified: ['shipped'] }, o('paid'), settings, now)).toBeNull();
  });
  it('выдан, отмена, новый — не наши статусы', () => {
    expect(statusToNotify({ status: 'shipped', notified: [] }, o('completed'), settings, now)).toBeNull();
    expect(statusToNotify({ status: 'paid', notified: [] }, o('cancelled'), settings, now)).toBeNull();
    expect(statusToNotify(null, o('draft'), settings, now)).toBeNull();
  });
  it('впервые пришёл: свежий — пишем, старый («за 30 дней») — нет', () => {
    expect(statusToNotify(null, o('paid', 3), settings, now)).toBe('paid');
    expect(statusToNotify(null, o('shipped', 24 * 10), settings, now)).toBeNull();
  });
  it('выключено в настройках — молчим', () => {
    const off = normalizeOrderNotify({ assembled: { enabled: false } });
    expect(statusToNotify({ status: 'paid', notified: [] }, o('assembled'), off, now)).toBeNull();
    expect(off.assembled.ru).toBe(DEFAULT_ORDER_NOTIFY.assembled.ru);
  });
});

/* ── База в памяти: клиент, диалог, сообщения, шаблоны, заказы ── */
function fakeDb(opts: { windowOpen: boolean; lastText?: string; template?: Record<string, unknown> }) {
  const t: Record<string, any[]> = {
    customer: [{ id: 'c1', waId: '77011234567', name: 'Айгерим', lastContactAt: new Date() }],
    conversation: [{
      id: 'v1', customerId: 'c1', lastMessageAt: new Date(),
      windowExpiresAt: new Date(Date.now() + (opts.windowOpen ? 5 : -5) * 3_600_000),
    }],
    message: opts.lastText ? [{ id: 'm0', conversationId: 'v1', direction: 'INBOUND', text: opts.lastText }] : [],
    messageTemplate: opts.template ? [opts.template] : [],
    shopOrder: [], deal: [], dealEvent: [],
    pipelineStage: [{ id: 's-new', name: 'Новый', kind: 'NEW', position: 0 }, { id: 's-order', name: 'Заказ', kind: 'ORDER', position: 1 },
      { id: 's-won', name: 'Выдан', kind: 'WON', position: 2 }, { id: 's-lost', name: 'Отказ', kind: 'LOST', position: 3 }],
  };
  const phone = { id: 'p1', accountId: 'a1', status: 'CONNECTED' };
  let n = 0;
  const match = (row: any, where: any = {}): boolean => Object.entries(where).every(([k, v]: [string, any]) => {
    if (k === 'NOT') return !(row.notified ?? []).includes(v.notified.has);
    if (k === 'phoneNumber' || k === 'stage') return true;
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('endsWith' in v) return String(row[k]).endsWith(v.endsWith);
      if ('not' in v) return row[k] !== v.not;
      if ('notIn' in v) return !v.notIn.includes(row[k]);
    }
    return v === null ? row[k] == null : row[k] === v;
  });
  const model = (name: string) => ({
    findFirst: async (a: any = {}) => {
      const r = t[name]!.filter((x) => match(x, a.where)).at(-1);
      if (!r) return null;
      if (name === 'conversation' && a.include) return { ...r, customer: t.customer![0], phoneNumber: phone };
      return a.include?.stage ? { ...r, stage: t.pipelineStage!.find((s) => s.id === r.stageId) } : { ...r };
    },
    findMany: async () => t[name]!.map((x) => ({ ...x })),
    create: async (a: any) => { const r = { id: `${name}-${++n}`, archivedAt: null, notified: [], stageChangedAt: new Date(), ...a.data }; t[name]!.push(r); return r; },
    createMany: async () => ({ count: 0 }),
    updateMany: async (a: any) => {
      const rows = t[name]!.filter((x) => match(x, a.where));
      for (const x of rows) {
        for (const [k, v] of Object.entries(a.data) as [string, any][]) {
          if (v && typeof v === 'object' && 'push' in v) x[k] = [...(x[k] ?? []), v.push];
          else x[k] = v;
        }
      }
      return { count: rows.length };
    },
  });
  return { db: Object.fromEntries(Object.keys(t).map((k) => [k, model(k)])) as never, t };
}

beforeEach(() => { sent.text = []; sent.template = []; });

describe('отправка клиенту', () => {
  it('окно открыто, клиент писал по-казахски — текст на казахском, в диалоге как ответ ассистента', async () => {
    const { db, t } = fakeDb({ windowOpen: true, lastText: 'Тапсырысым қашан келеді?' });
    const r = await sendOrderStatus(db, { order: order(), status: 'shipped', customerId: 'c1', settings });
    expect(r).toMatchObject({ sent: true, via: 'text' });
    expect(sent.text[0].text).toMatch(/^Айгерим, №148 тапсырысыңыз жіберілді/);
    expect(t.message!.at(-1)).toMatchObject({ direction: 'OUTBOUND', authorType: 'AI', metadata: { orderNotify: 'shipped' } });
  });
  it('окно закрыто, шаблона нет — не пишем и объясняем почему', async () => {
    const { db } = fakeDb({ windowOpen: false });
    const r = await sendOrderStatus(db, { order: order(), status: 'shipped', customerId: 'c1', settings });
    expect(r.sent).toBe(false);
    expect(r.reason).toMatch(/24 часов/);
    expect(sent.text).toHaveLength(0);
  });
  it('окно закрыто, выбран шаблон — поля по названию: имя, номер, трек', async () => {
    const template = { id: 'tp1', title: 'Трек-номер', name: 'order_shipped', language: 'ru', status: 'APPROVED', accountId: 'a1',
      body: '{{1}}, заказ {{2}} отправлен. Трек: {{3}}. {{4}}', variables: ['имя', 'номер', 'трек', 'промокод'] };
    const { db } = fakeDb({ windowOpen: false, template });
    const s = normalizeOrderNotify({ shipped: { templateId: 'tp1' } });
    const r = await sendOrderStatus(db, { order: order(), status: 'shipped', customerId: 'c1', settings: s });
    expect(r).toMatchObject({ sent: true, via: 'template' });
    expect(sent.template[0].variables).toEqual(['Айгерим', '№148', 'RR123KZ', '—']);
  });
});

describe('из склада', () => {
  it('склад прислал «отправлен» дважды подряд — клиенту одно сообщение', async () => {
    const { db, t } = fakeDb({ windowOpen: true, lastText: 'спасибо' });
    await applyShopOrder(db, order({ status: 'paid' }), undefined, null);
    await applyShopOrder(db, order({ status: 'shipped' }), undefined, null);
    await applyShopOrder(db, order({ status: 'shipped' }), undefined, null);
    expect(sent.text.map((x) => x.text.split('\n')[0])).toEqual(['Айгерим, оплату получили, спасибо! 🙏', 'Айгерим, заказ №148 отправлен 🚚']);
    expect(t.shopOrder![0].notified).toEqual(['paid', 'shipped']);
    expect(t.dealEvent!.at(-1).text).toMatch(/Клиенту написали/);
  });
  it('без настроек (старый вызов) — не пишем', async () => {
    const { db } = fakeDb({ windowOpen: true });
    await applyShopOrder(db, order({ status: 'paid' }));
    expect(sent.text).toHaveLength(0);
  });
});
