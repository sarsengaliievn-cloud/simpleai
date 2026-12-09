import { prisma, forCompany } from '@wa/db';
import { getProvider, type InboundMessage, type StatusUpdate, type EchoMessage } from '@wa/whatsapp';
import { windowExpiryFrom, ensureOpenDeal, recordAdSource, autoAssignConversation, warmCatalog, reopenConversation, reviewContext, classifyReviewReply, handleReviewReply, openComplaint, tagComplaintFollowUp, handleComplaintInbound, type InboundMessageJob } from '@wa/core';
import { scheduleAiReply } from '../queues.js';

/**
 * Разбор события вебхука: клиент, диалог, сообщение, ответ ассистента.
 *
 * Обработка идемпотентна: BullMQ повторяет упавшую задачу, и повтор не
 * должен ни дублировать сообщение, ни второй раз отвечать клиенту, ни
 * накручивать счётчик непрочитанных.
 */
export async function processInboundMessage({ webhookEventId }: InboundMessageJob) {
  const event = await prisma.webhookEvent.findUnique({ where: { id: webhookEventId } });
  if (!event) throw new Error(`WebhookEvent ${webhookEventId} не найден`);
  if (event.status === 'PROCESSED' || event.status === 'IGNORED') return;

  await prisma.webhookEvent.update({
    where: { id: event.id },
    data: { status: 'PROCESSING', attempts: { increment: 1 } },
  });

  try {
    const provider = getProvider();
    const messages = provider.parseWebhook(event.payload);
    const statuses = provider.parseStatuses(event.payload);
    let companyId: string | null = null;
    let handled = 0;

    for (const inbound of messages) {
      const owner = await handleOne(inbound);
      if (owner) {
        companyId = owner;
        handled += 1;
      }
    }

    // Менеджер ответил клиенту с телефона (Coexistence) — сохраняем в
    // переписку и убираем ассистента из этого диалога.
    for (const echo of provider.parseEchoes(event.payload)) {
      const owner = await handleEcho(echo);
      if (owner) {
        companyId = owner;
        handled += 1;
      }
    }

    // Статусы «доставлено / прочитано / не доставлено» для наших сообщений.
    let missing = 0;
    for (const status of statuses) {
      const owner = await handleStatus(status);
      if (owner === 'missing') missing += 1;
      else if (owner) {
        companyId = owner;
        handled += 1;
      }
    }

    // Meta может прислать «доставлено» раньше, чем мы успели записать своё
    // исходящее сообщение. Свежее событие — повторяем позже (BullMQ, с паузой).
    // Старое — значит, сообщение отправлено не через нас, игнорируем.
    // event прочитан до увеличения счётчика: это номер текущей попытки.
    const attempt = event.attempts + 1;
    const fresh = Date.now() - event.receivedAt.getTime() < 120_000 && attempt < 3;
    if (missing > 0 && fresh) {
      throw new Error(`статус пришёл раньше сообщения (${missing}), повтор`);
    }

    await prisma.webhookEvent.update({
      where: { id: event.id },
      data: {
        // Ни одно сообщение не адресовано нашим активным номерам — событие не наше.
        status: handled > 0 ? 'PROCESSED' : 'IGNORED',
        processedAt: new Date(),
        companyId,
        lastError: null,
      },
    });
  } catch (error) {
    await prisma.webhookEvent.update({
      where: { id: event.id },
      data: { status: 'FAILED', lastError: (error as Error).message.slice(0, 1000) },
    }).catch(() => {});
    throw error;
  }
}

const RANK = { PENDING: 0, SENT: 1, DELIVERED: 2, READ: 3, FAILED: 4 } as const;
type Status = keyof typeof RANK;

/**
 * Статусы приходят не по порядку: «прочитано» может прийти раньше
 * «доставлено». Двигаем статус только вперёд — иначе прочитанное
 * сообщение откатилось бы в «доставлено».
 */
async function handleStatus(update: StatusUpdate): Promise<string | 'missing' | null> {
  const message = await prisma.message.findFirst({
    where: { providerMessageId: update.providerMessageId, direction: 'OUTBOUND' },
    select: { id: true, companyId: true, conversationId: true },
  });
  if (!message) return 'missing';

  // Статус должен прийти на номер той же компании, что отправила сообщение.
  const number = await prisma.whatsAppPhoneNumber.findUnique({ where: { phoneNumberId: update.phoneNumberId } });
  if (!number || number.companyId !== message.companyId) return null;

  const next = update.status.toUpperCase() as Status;
  const lower = (Object.keys(RANK) as Status[]).filter((s) => RANK[s] < RANK[next]);
  const db = forCompany(prisma, message.companyId);

  const { count } = await db.message.updateMany({
    where: { id: message.id, status: { in: lower } },
    data: { status: next, ...(next === 'FAILED' ? { errorCode: update.errorCode ?? 'unknown' } : {}) },
  });

  // Не доставлено — менеджер должен это увидеть в переписке, а не гадать.
  if (count > 0 && next === 'FAILED') {
    await db.message.create({
      data: {
        conversationId: message.conversationId,
        direction: 'OUTBOUND',
        authorType: 'SYSTEM',
        text: `Сообщение не доставлено клиенту${update.errorTitle ? `: ${update.errorTitle}` : ''}${update.errorCode ? ` (код ${update.errorCode})` : ''}`,
        status: 'SENT',
        sentAt: new Date(),
      } as never,
    });
  }

  return message.companyId;
}

/** Возвращает companyId, если сообщение принято, иначе null. */
async function handleOne(inbound: InboundMessage): Promise<string | null> {
  const number = await prisma.whatsAppPhoneNumber.findUnique({
    where: { phoneNumberId: inbound.phoneNumberId },
  });

  // Номер не наш или клиент его отключил — не принимаем и не отвечаем.
  if (!number || number.status === 'DISCONNECTED') return null;

  const db = forCompany(prisma, number.companyId);

  // Повтор задачи после частичного выполнения: сообщение уже сохранено.
  const already = await db.message.findFirst({
    where: { providerMessageId: inbound.providerMessageId },
    select: { id: true },
  });
  if (already) return number.companyId;

  // createMany + skipDuplicates вместо create: два сообщения нового клиента
  // обрабатываются параллельно, и второе не должно падать на уникальном индексе.
  await db.customer.createMany({
    data: [{
      waId: inbound.from,
      phone: `+${inbound.from}`,
      name: inbound.profileName ?? null,
      firstContactAt: inbound.timestamp,
    }] as never,
    skipDuplicates: true,
  });
  const customer = await db.customer.findFirst({ where: { waId: inbound.from } });
  if (!customer) throw new Error(`Не удалось создать клиента ${inbound.from}`);
  if (!customer.name && inbound.profileName) {
    await db.customer.updateMany({ where: { id: customer.id }, data: { name: inbound.profileName } });
  }

  // Клиент написал в закрытый диалог — открываем его же: история одна, как в WhatsApp.
  let conversation = await db.conversation.findFirst({
    where: { customerId: customer.id },
    orderBy: { lastMessageAt: 'desc' },
  });
  if (conversation?.status === 'CLOSED') {
    await reopenConversation(db, conversation.id, { byCustomer: true });
    conversation = { ...conversation, status: 'OPEN' };
  }
  if (!conversation) {
    conversation = await db.conversation.create({
      data: { customerId: customer.id, phoneNumberId: number.id } as never,
    });
  }

  // Клиент отвечает на просьбу об отзыве (агент «Отзывы» склада)?
  // «Спасибо, всё отлично» или жалоба — не новый покупатель: сделку не заводим.
  // Открытое обращение (брак/возврат) — подробности к нему, тоже не новая сделка.
  const complaint = await openComplaint(db, conversation.id, inbound.timestamp);
  const review = complaint ? null : await reviewContext(db, conversation.id, inbound.timestamp);
  const reviewOnly = !!complaint || (!!review && (review.priorVerdict === 'bad' || (inbound.type === 'text' && classifyReviewReply(inbound.text) !== 'other')));

  // Сделка в CRM заводится сама: до сохранения сообщения, чтобы повтор
  // задачи (сообщение уже есть — выходим раньше) её не пропустил.
  const deal = reviewOnly ? null : await ensureOpenDeal(db, { customerId: customer.id, conversationId: conversation.id, at: inbound.timestamp });
  // Пришёл с рекламы «Написать в WhatsApp» — видно, какое объявление приводит клиентов.
  if (deal && inbound.referral) await recordAdSource(db, deal.id, inbound.referral);

  let saved: { id: string };
  try {
    saved = await db.message.create({
      data: {
        conversationId: conversation.id,
        direction: 'INBOUND',
        authorType: 'CUSTOMER',
        type: inbound.type.toUpperCase() as never,
        text: inbound.text ?? null,
        mediaUrl: null,
        mediaMimeType: inbound.mediaMimeType ?? null,
        providerMessageId: inbound.providerMessageId,
        status: 'DELIVERED',
        sentAt: inbound.timestamp,
        metadata: inbound.mediaId ? { mediaId: inbound.mediaId, ...(inbound.fileName ? { fileName: inbound.fileName } : {}) } : undefined,
      } as never,
      select: { id: true },
    });
  } catch (error) {
    // Параллельный дубль успел раньше — это не ошибка, просто выходим.
    if ((error as { code?: string }).code === 'P2002') return number.companyId;
    throw error;
  }

  await db.conversation.updateMany({
    where: { id: conversation.id },
    data: {
      lastMessageAt: inbound.timestamp,
      windowExpiresAt: windowExpiryFrom(inbound.timestamp),
      unreadCount: { increment: 1 },
      // Клиент написал в диалог, который вёлся с другого номера компании, —
      // отвечать нужно с того, на который он пишет сейчас.
      phoneNumberId: number.id,
    },
  });

  await db.customer.updateMany({
    where: { id: customer.id },
    data: { lastContactAt: inbound.timestamp },
  });

  // Ответ ассистента — отдельной отложенной задачей (буферизация). Голосовые
  // расшифровывает уже она: так расшифровка не гоняется наперегонки со
  // следующим сообщением клиента. Ошибка постановки не должна ронять приём:
  // сообщение уже сохранено, менеджер его увидит.
  const config = await db.aIConfiguration.findFirst();
  const canReply = conversation.mode === 'AI' && !!config?.enabled;
  // Подробности к открытому обращению (текст, фото) — ведёт менеджер, бот молчит.
  if (complaint) {
    await tagComplaintFollowUp(db, saved.id, complaint.complaintId);
    return number.companyId;
  }
  if (review) {
    try {
      const r = await handleReviewReply(db, {
        conversationId: conversation.id, messageId: saved.id, text: inbound.text ?? null, type: inbound.type.toUpperCase(),
        at: inbound.timestamp, ctx: review, canReply,
      });
      if (r.handled) {
        // Жалобу — сразу менеджеру на смене.
        if (r.verdict === 'bad') {
          await autoAssignConversation(db, { companyId: number.companyId, conversationId: conversation.id }).catch((error) =>
            console.error('[crm] авто-распределение:', (error as Error).message),
          );
        }
        return number.companyId;
      }
    } catch (error) {
      // Не разобрали ответ — пусть отвечает обычный ассистент.
      console.error('[review] ответ на отзыв:', (error as Error).message);
    }
  }
  // Сенім: жалоба на брак, возврат, обмен — в любом диалоге.
  try {
    const c = await handleComplaintInbound(db, {
      conversationId: conversation.id, customerId: customer.id, phone: customer.waId, messageId: saved.id,
      text: inbound.text ?? null, type: inbound.type.toUpperCase(), at: inbound.timestamp, canReply,
    });
    if (c.handled) {
      if (c.started) {
        await autoAssignConversation(db, { companyId: number.companyId, conversationId: conversation.id }).catch((error) =>
          console.error('[crm] авто-распределение:', (error as Error).message),
        );
      }
      return number.companyId;
    }
  } catch (error) {
    console.error('[complaint] разбор жалобы:', (error as Error).message);
  }
  if (conversation.mode === 'AI' && config?.enabled) {
    // Пока бот ждёт, допишет ли клиент, — подтягиваем склад, чтобы ответ не ждал его.
    if (config.catalogUrl.trim()) warmCatalog({ url: config.catalogUrl.trim() });
    try {
      await scheduleAiReply(
        { companyId: number.companyId, conversationId: conversation.id, inboundMessageId: saved.id },
        config.replyDelaySec,
      );
    } catch (error) {
      console.error('[ai] не удалось поставить ответ в очередь:', (error as Error).message);
    }
  } else {
    // Бот не отвечает — клиента сразу получает менеджер на смене (если
    // включено авто-распределение и клиент ещё ни за кем не закреплён).
    await autoAssignConversation(db, { companyId: number.companyId, conversationId: conversation.id }).catch((error) =>
      console.error('[crm] авто-распределение:', (error as Error).message),
    );
  }

  return number.companyId;
}

/**
 * Ответ менеджера из приложения WhatsApp Business на телефоне.
 *
 * Номер в режиме Coexistence работает и в панели, и на телефоне. Если
 * менеджер уже пишет клиенту с телефона, ассистент не должен влезать в
 * разговор: диалог переходит менеджеру. Вернуть ассистента — кнопкой в панели.
 */
async function handleEcho(echo: EchoMessage): Promise<string | null> {
  const number = await prisma.whatsAppPhoneNumber.findUnique({ where: { phoneNumberId: echo.phoneNumberId } });
  if (!number || number.status === 'DISCONNECTED') return null;

  const db = forCompany(prisma, number.companyId);

  // Повтор задачи или сообщение, которое мы сами отправили через API.
  const already = await db.message.findFirst({ where: { providerMessageId: echo.providerMessageId }, select: { id: true } });
  if (already) return number.companyId;

  // Менеджер мог написать первым — клиента в базе ещё нет.
  await db.customer.createMany({
    data: [{ waId: echo.to, phone: `+${echo.to}`, firstContactAt: echo.timestamp }] as never,
    skipDuplicates: true,
  });
  const customer = await db.customer.findFirst({ where: { waId: echo.to } });
  if (!customer) throw new Error(`Не удалось создать клиента ${echo.to}`);

  let conversation = await db.conversation.findFirst({
    where: { customerId: customer.id },
    orderBy: { lastMessageAt: 'desc' },
  });
  // Менеджер написал с телефона в закрытый диалог — значит, работа идёт снова.
  if (conversation?.status === 'CLOSED') {
    await reopenConversation(db, conversation.id, { byCustomer: true });
    conversation = { ...conversation, status: 'OPEN' };
  }
  if (!conversation) {
    conversation = await db.conversation.create({
      data: { customerId: customer.id, phoneNumberId: number.id, mode: 'HUMAN' } as never,
    });
  }
  await ensureOpenDeal(db, { customerId: customer.id, conversationId: conversation.id, at: echo.timestamp });

  try {
    await db.message.create({
      data: {
        conversationId: conversation.id,
        direction: 'OUTBOUND',
        authorType: 'MANAGER',
        type: echo.type.toUpperCase() as never,
        text: echo.text ?? null,
        mediaMimeType: echo.mediaMimeType ?? null,
        providerMessageId: echo.providerMessageId,
        status: 'SENT',
        sentAt: echo.timestamp,
        metadata: { source: 'phone', ...(echo.mediaId ? { mediaId: echo.mediaId } : {}), ...(echo.fileName ? { fileName: echo.fileName } : {}) },
      } as never,
    });
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') return number.companyId;
    throw error;
  }

  // Менеджер видел переписку на телефоне — непрочитанных больше нет.
  await db.conversation.updateMany({
    where: { id: conversation.id },
    data: { lastMessageAt: echo.timestamp, unreadCount: 0, phoneNumberId: number.id },
  });

  // Ассистент уступает диалог. Пометка — только при переключении, не на
  // каждое сообщение менеджера.
  const { count } = await db.conversation.updateMany({
    where: { id: conversation.id, mode: 'AI' },
    data: { mode: 'HUMAN' },
  });
  if (count > 0) {
    await db.message.create({
      data: {
        conversationId: conversation.id,
        direction: 'OUTBOUND',
        authorType: 'SYSTEM',
        text: 'Менеджер ответил клиенту с телефона — ассистент в этом диалоге больше не отвечает. Вернуть его можно кнопкой «Вернуть ассистенту».',
        status: 'SENT',
        sentAt: new Date(),
      } as never,
    });
  }

  return number.companyId;
}
