/**
 * Сообщение клиенту, когда склад меняет статус заказа: оплачен, собран,
 * отправлен. Клиенту не нужно спрашивать «где мой заказ» — бот пишет сам,
 * на языке, на котором клиент писал.
 *
 * WhatsApp разрешает обычный текст только 24 часа после последнего
 * сообщения клиента. Позже — только одобренный Meta шаблон: если владелец
 * выбрал его для статуса, уходит шаблон, иначе сообщение не отправляется
 * (в истории сделки остаётся пометка почему).
 */
import type { TenantClient } from '@wa/db';
import type { ShopOrderInput, ShopStatus } from './shop-orders.js';
import { guessLang } from './ai/rag.js';
import { sendWhatsAppText, sendWhatsAppTemplate } from './whatsapp-send.js';
import { renderTemplate, NAME_VARIABLE } from './templates.js';

export {
  NOTIFY_STATUSES, NOTIFY_STATUS_LABEL, ORDER_PLACEHOLDERS, DEFAULT_ORDER_NOTIFY, normalizeOrderNotify, renderOrderMessage,
} from './order-notify-text.js';
export type { NotifyStatus, StatusMessage, OrderNotifySettings, OrderPlaceholder } from './order-notify-text.js';
import {
  NOTIFY_STATUSES, type NotifyStatus, type OrderNotifySettings, type OrderPlaceholder, renderOrderMessage,
} from './order-notify-text.js';

const money = (n: number) => `${new Intl.NumberFormat('ru-RU').format(n).replace(/[  ]/g, ' ')} ₸`;

/** Значения подстановок для заказа. */
export function orderValues(order: ShopOrderInput, customerName: string | null): Record<OrderPlaceholder, string> {
  const goods = order.items.map((i) => `${i.name}${i.size ? `, р. ${i.size}` : ''}${i.qty > 1 ? ` ×${i.qty}` : ''}`).join('; ');
  return {
    имя: (customerName || order.clientName || '').trim().split(/\s+/)[0] ?? '',
    номер: order.number ? `№${order.number}` : '',
    товары: goods.length > 300 ? `${goods.slice(0, 297)}…` : goods,
    сумма: order.total ? money(order.total) : '',
    город: order.city ?? '',
    доставка: order.carrier ?? '',
    трек: order.track ?? '',
    ссылка: order.trackUrl ?? '',
  };
}

const RANK: Record<ShopStatus, number> = { draft: 0, paid: 1, assembled: 2, shipped: 3, completed: 4, returned: 4, cancelled: 4 };
const FRESH_MS = 48 * 3_600_000;

/**
 * О каком статусе писать клиенту, или null. Только при смене статуса и
 * только вперёд (исправили «Отправлен» обратно на «Собран» — молчим).
 * Заказ, который склад прислал впервые (подключили интеграцию, «Отправить
 * за 30 дней»), — только если он свежий: старым клиентам не пишем.
 */
export function statusToNotify(
  prev: { status: string; notified: string[] } | null,
  order: Pick<ShopOrderInput, 'status' | 'orderedAt' | 'shippedAt'>,
  settings: OrderNotifySettings,
  now = new Date(),
): NotifyStatus | null {
  const st = order.status as NotifyStatus;
  if (!(NOTIFY_STATUSES as readonly string[]).includes(st) || !settings[st].enabled) return null;
  if (prev) {
    if (prev.status === st || prev.notified.includes(st)) return null;
    const done = Math.max(RANK[prev.status as ShopStatus] ?? 0, ...prev.notified.map((s) => RANK[s as ShopStatus] ?? 0));
    if (RANK[st] <= done) return null;
    return st;
  }
  const at = (st === 'shipped' && order.shippedAt) || order.orderedAt;
  return now.getTime() - at.getTime() <= FRESH_MS ? st : null;
}

export type NotifyOutcome = { status: NotifyStatus; sent: boolean; via?: 'text' | 'template'; reason?: string; text?: string };

/**
 * Написать клиенту о статусе заказа: в открытое окно — текстом на его
 * языке, в закрытое — выбранным шаблоном. Сообщение ложится в диалог как
 * ответ ассистента.
 */
export async function sendOrderStatus(
  db: TenantClient,
  input: { order: ShopOrderInput; status: NotifyStatus; customerId: string; settings: OrderNotifySettings },
): Promise<NotifyOutcome> {
  const { order, status, settings } = input;
  const conf = settings[status];
  const conversation = await db.conversation.findFirst({
    where: { customerId: input.customerId, phoneNumber: { status: { not: 'DISCONNECTED' } } },
    orderBy: { lastMessageAt: 'desc' },
    include: { customer: true, phoneNumber: true },
  });
  if (!conversation?.phoneNumber) return { status, sent: false, reason: 'у клиента нет диалога с подключённым номером WhatsApp' };

  const values = orderValues(order, conversation.customer.name);
  const windowOpen = !!conversation.windowExpiresAt && conversation.windowExpiresAt.getTime() > Date.now() + 60_000;
  const now = new Date();

  if (windowOpen) {
    const last = await db.message.findFirst({
      where: { conversationId: conversation.id, direction: 'INBOUND', text: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { text: true },
    });
    const lang = last?.text ? guessLang(last.text) : 'ru';
    const body = renderOrderMessage(conf[lang] || conf.ru, values);
    if (!body) return { status, sent: false, reason: 'пустой текст сообщения' };
    const sent = await sendWhatsAppText(db, { phoneNumberRowId: conversation.phoneNumber.id, to: conversation.customer.waId, text: body, retries: 1 });
    await db.message.create({
      data: {
        conversationId: conversation.id, direction: 'OUTBOUND', authorType: 'AI', type: 'TEXT', text: body,
        providerMessageId: sent.providerMessageId, status: 'SENT', sentAt: now,
        metadata: { orderNotify: status, shopOrder: order.id },
      } as never,
    });
    await db.conversation.updateMany({ where: { id: conversation.id }, data: { lastMessageAt: now } });
    return { status, sent: true, via: 'text', text: body };
  }

  // Окно закрыто — только шаблон.
  const template = conf.templateId ? await db.messageTemplate.findFirst({ where: { id: conf.templateId } }) : null;
  if (!template) return { status, sent: false, reason: 'прошло больше 24 часов с сообщения клиента, а шаблон для этого статуса не выбран' };
  if (template.status !== 'APPROVED') return { status, sent: false, reason: `шаблон «${template.title}» не одобрен Meta` };
  if (template.accountId !== conversation.phoneNumber.accountId) return { status, sent: false, reason: `шаблон «${template.title}» создан для другого номера` };

  // Поля шаблона по названию: «имя», «номер», «трек»… Чего нет — прочерк (Meta не принимает пустое).
  const variables = template.variables.map((label) => {
    const key = label.trim().toLowerCase();
    const v = key === NAME_VARIABLE ? values.имя || 'уважаемый клиент' : (values as Record<string, string>)[key] ?? '';
    return (v || '—').replace(/[\n\t]+/g, ' ').slice(0, 200);
  });
  const sent = await sendWhatsAppTemplate(db, {
    phoneNumberRowId: conversation.phoneNumber.id, to: conversation.customer.waId,
    templateName: template.name, languageCode: template.language, variables,
  });
  const body = renderTemplate(template.body, variables);
  await db.message.create({
    data: {
      conversationId: conversation.id, direction: 'OUTBOUND', authorType: 'AI', type: 'TEMPLATE', text: body,
      providerMessageId: sent.providerMessageId, status: 'SENT', sentAt: now,
      metadata: { orderNotify: status, shopOrder: order.id, template: template.name, templateTitle: template.title },
    } as never,
  });
  await db.conversation.updateMany({ where: { id: conversation.id }, data: { lastMessageAt: now } });
  return { status, sent: true, via: 'template', text: body };
}
