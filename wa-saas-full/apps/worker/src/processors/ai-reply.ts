import { prisma, forCompany } from '@wa/db';
import {
  answerQuestion,
  handoffAck,
  funnelAskBlock,
  isWindowOpen,
  isWithinWorkingHours,
  splitReply,
  typingDelayMs,
  decryptSecret,
  transcribeAudio,
  describePhoto,
  hasBalance,
  recordUsage,
  resolveAI,
  billingProvider,
  estimateAudioSeconds,
  type AIChoice,
  sendWhatsAppText,
  markWhatsAppRead,
  sendErrorText,
  type AiReplyJob,
  aiErrorReason,
  autoAssignConversation,
  orderConfirmation,
  moveLeadReady,
  leadStarted,
  leadLines,
  partnerReply,
  startComplaint,
  sendWhatsAppMedia,
  assertPublicUrl,
  type AnswerResult,
  shopOrdersBlock,
} from '@wa/core';
import { getProvider } from '@wa/whatsapp';

type Db = ReturnType<typeof forCompany>;

/** Сообщение «вне графика» — не чаще раза в 12 часов на диалог, иначе это спам. */
const OFF_HOURS_REPEAT_MS = 12 * 60 * 60 * 1000;
/** Ответ на фото — не чаще раза в 2 часа; следующее фото уже к менеджеру. */
const PHOTO_REPEAT_MS = 2 * 60 * 60 * 1000;

/** Вложения, которые ассистент не видит, — на них отвечает человек. */
const NEEDS_EYES = new Set(['IMAGE', 'VIDEO', 'DOCUMENT', 'LOCATION']);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ответ ассистента на серию сообщений клиента. Запускается из очереди
 * ai-reply с задержкой (буферизация), см. apps/worker/src/queues.ts.
 */
export async function generateAiReply({ companyId, conversationId, inboundMessageId }: AiReplyJob) {
  const db = forCompany(prisma, companyId);

  const company = await prisma.company.findUniqueOrThrow({ where: { id: companyId } });
  const config = await db.aIConfiguration.findFirst();
  if (!config || !config.enabled) return;

  const conversation = await db.conversation.findFirst({
    where: { id: conversationId },
    include: {
      customer: true,
      phoneNumber: { include: { account: { select: { accessToken: true } } } },
      messages: { orderBy: { createdAt: 'desc' }, take: 20 },
    },
  });
  if (!conversation || conversation.mode !== 'AI') return;

  // Системные пометки («передано менеджеру») в счёт не идут.
  const ordered = [...conversation.messages].reverse().filter((m) => m.authorType !== 'SYSTEM');
  const last = ordered.at(-1);
  if (!last || last.direction !== 'INBOUND') return;

  // Буферизация: клиент прислал три сообщения подряд — три задачи. Отвечает
  // только задача последнего сообщения: к её запуску серия уже закончилась.
  if (last.id !== inboundMessageId) return;

  // Менеджер недавно писал сам (из панели или с телефона) — он в разговоре.
  // Бот не встревает, пока человек молчит меньше MANAGER_PAUSE_MIN минут.
  const managerAt = conversation.messages.find((m) => m.direction === 'OUTBOUND' && m.authorType === 'MANAGER')?.createdAt;
  if (managerAt && Date.now() - managerAt.getTime() < MANAGER_PAUSE_MS) {
    console.log(`[ai] ${conversationId}: менеджер в разговоре — бот молчит`);
    return;
  }

  // Сообщения клиента, идущие подряд в конце, — это один вопрос.
  let tailStart = ordered.length;
  while (tailStart > 0 && ordered[tailStart - 1]!.direction === 'INBOUND') tailStart -= 1;
  const tail = ordered.slice(tailStart);

  // ── Рабочие часы ───────────────────────────
  if (config.workingHoursEnabled && !isWithinWorkingHours(new Date(), company.timezone, {
    days: config.workingDays, start: config.workStart, end: config.workEnd,
  })) {
    await sendOffHoursNotice(db, conversation, config.offHoursMessage);
    console.log(`[ai] ${conversationId}: вне рабочих часов, ассистент молчит`);
    return;
  }

  // Что клиент писал последним — по этому выбираем язык и обращение
  // в коротком «передаю менеджеру».
  const clientSample = ordered.filter((m) => m.direction === 'INBOUND').slice(-5).map((m) => m.text ?? '').join('\n');

  // ── Баланс ИИ ──────────────────────────────
  // Денег нет — бот не отвечает, клиент уходит к людям. Пометка одна на диалог.
  if (!(await hasBalance(companyId))) {
    await ackHandOff(db, conversationId, clientSample);
    await handOff(db, conversationId, 'Баланс ИИ закончился — бот передал диалог менеджеру. Пополните баланс в разделе «Баланс».', { billing: 'empty' });
    console.log(`[ai] ${conversationId}: баланс ИИ исчерпан — передано менеджеру`);
    return;
  }
  const choice = resolveAI(config);

  // ── Голосовые → текст ──────────────────────
  for (const message of tail) {
    if (message.type !== 'AUDIO' || message.text) continue;
    const meta = (message.metadata ?? {}) as { mediaId?: string; transcribed?: boolean };
    if (!config.transcribeVoice || !meta.mediaId || meta.transcribed === false) continue;
    message.text = await transcribeVoice(db, message.id, meta.mediaId, conversation.phoneNumber?.account.accessToken, { companyId, conversationId, choice });
  }

  // ── Фото → описание ────────────────────────
  // Бот смотрит на фото («чёрные зимние ботинки, мех внутри») и ищет
  // похожие на складе: клиент получает ответ, а не «передаю менеджеру».
  const seen = new Map<string, string>();
  if (tail.some((m) => m.type === 'IMAGE') && !tail.some((m) => NEEDS_EYES.has(m.type) && m.type !== 'IMAGE')) {
    const token = conversation.phoneNumber?.account.accessToken;
    for (const m of tail.filter((x) => x.type === 'IMAGE').slice(-3)) {
      const meta = (m.metadata ?? {}) as { mediaId?: string; photoText?: string };
      const text = meta.photoText ?? (meta.mediaId ? await seePhoto(db, m.id, meta.mediaId, token, { companyId, conversationId, choice }) : null);
      if (text) seen.set(m.id, text);
    }
  }

  // ── Вложения, которых ассистент не понимает ─
  // Фото, которое не удалось разглядеть, — сюда: без картинки ассистент
  // ответил бы наугад, а это ровно то, что запрещает базовое правило.
  // Фото и задан «ответ на фото» — бот сам отвечает (каталог, просьба написать
  // артикул) и ведёт разговор дальше. Повторное фото в течение 2 часов —
  // значит, клиент так и не нашёл модель: зовём человека.
  const blind = (m: (typeof tail)[number]) => (m.type === 'AUDIO' && !m.text) || (NEEDS_EYES.has(m.type) && !seen.has(m.id));
  const photoReply = config.photoReply.trim();
  if (photoReply && tail.some((m) => m.type === 'IMAGE' && blind(m)) && !tail.some((m) => blind(m) && m.type !== 'IMAGE')) {
    const recent = await db.message.findFirst({
      where: { conversationId, authorType: 'AI', createdAt: { gte: new Date(Date.now() - PHOTO_REPEAT_MS) }, metadata: { path: ['photoReply'], equals: true } },
      select: { id: true },
    });
    if (!recent) {
      const outcome = await sendAsAssistant(db, conversationId, photoReply, { photoReply: true });
      if (typeof outcome === 'object') {
        await handOff(db, conversationId, `Ассистент хотел ответить на фото, но WhatsApp не принял сообщение: ${outcome.reason} Диалог передан менеджеру.`, { error: outcome.error });
      } else if (outcome === 'sent' && last.providerMessageId && conversation.phoneNumber) {
        await markWhatsAppRead(db, { phoneNumberRowId: conversation.phoneNumber.id, providerMessageId: last.providerMessageId });
      }
      console.log(`[ai] ${conversationId}: фото — отправлен ответ на фото (${outcome === 'sent' ? 'ок' : 'не ушёл'})`);
      return;
    }
    await handOff(db, conversationId, 'Клиент снова прислал фото — похоже, сам модель не нашёл. Диалог передан менеджеру.', { attachment: 'IMAGE', repeat: true });
    return;
  }

  const attachment = tail.find(blind);
  if (attachment) {
    const what = attachment.type;
    await ackHandOff(db, conversationId, clientSample);
    await handOff(db, conversationId, ATTACHMENT_REASON[what] ?? 'Клиент прислал вложение', { attachment: what });
    console.log(`[ai] ${conversationId}: вложение ${what} — передано менеджеру`);
    return;
  }

  // Фото — описанием в скобках, подпись к фото — следом.
  const asText = (m: (typeof ordered)[number], photo: string | undefined) =>
    photo ? `[Фото клиента: ${photo}]${m.text ? `\n${m.text}` : ''}` : m.text;
  const question = tail.map((m) => asText(m, seen.get(m.id))).filter(Boolean).join('\n');
  // Только стикеры и реакции — отвечать не на что, менеджера тоже не дёргаем.
  if (!question) return;

  // Память диалога: всё, что было до этой серии вопросов.
  // Фото, которые бот уже разглядел раньше, — тоже в памяти, описанием.
  const history = ordered.slice(0, tailStart)
    .map((m) => ({ m, content: asText(m, m.type === 'IMAGE' ? ((m.metadata ?? {}) as { photoText?: string }).photoText : undefined) }))
    .filter((x) => x.content)
    .map(({ m, content }) => ({ role: m.direction === 'INBOUND' ? ('user' as const) : ('assistant' as const), content: content! }));

  const catalog = config.catalogUrl.trim()
    ? { url: config.catalogUrl.trim(), productUrl: config.catalogProductUrl.trim() || null, photoUrl: config.catalogPhotos ? config.catalogPhotoUrl.trim() || null : null }
    : null;
  // Заказы клиента из склада за 4 месяца — бот ответит на «где моя посылка»
  const shopOrders = await db.shopOrder.findMany({
    where: { customerId: conversation.customerId, orderedAt: { gte: new Date(Date.now() - 120 * 864e5) } },
    orderBy: { orderedAt: 'desc' }, take: 3,
  });
  const orders = shopOrdersBlock(shopOrders);
  // Воронка: после ответа бот задаёт вопрос, который двигает клиента дальше
  // («Придёте в магазин?»), а ИИ-этапы потом ставят сделку по его ответу.
  const funnel = company.aiStages ? funnelAskBlock(await db.pipelineStage.findMany({ orderBy: { position: 'asc' } }), company.orderStageMap) : null;
  // Открытая сделка клиента: в ней заявка, которую бот уже собрал раньше.
  const openDeal = await db.deal.findFirst({
    where: { conversationId, archivedAt: null, stage: { kind: { notIn: ['WON', 'LOST'] } } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, lead: true },
  });
  const result = await answerQuestion({ companyId, company, config, question, history, catalog, orders, funnel, lead: openDeal?.lead, photo: seen.size > 0 });
  // Что клиент сказал для заявки — в сделку сразу: даже если ответит
  // следующая задача, она продолжит с этого места.
  if (openDeal && result.lead && leadStarted(result.lead) && JSON.stringify(result.lead) !== JSON.stringify(openDeal.lead ?? null)) {
    await db.deal.updateMany({ where: { id: openDeal.id }, data: { lead: result.lead } });
  }
  // ИИ снова отвечает — плашка «ИИ не работает» больше не нужна.
  if (config.lastErrorAt) {
    await db.aIConfiguration.updateMany({ data: { lastErrorAt: null, lastError: null } });
  }
  // Списание за ответ — даже если бот в итоге позвал менеджера: модель отработала.
  await recordUsage(companyId, 'reply', {
    provider: billingProvider(result.ai),
    model: result.ai.model,
    ...result.usage,
  }, conversationId);

  // Пока модель думала, клиент дописал ещё — отвечать на старую часть не
  // будем: задача нового сообщения ответит на всю серию разом. Иначе клиент
  // получает два ответа подряд, и второй повторяет первый.
  if (await newerInbound(db, conversationId, last.createdAt)) {
    console.log(`[ai] ${conversationId}: клиент дописал — ответит задача нового сообщения`);
    return;
  }
  const after = last.createdAt;

  // ── Жалоба на купленное → Сенім ────────────
  // ИИ понял, что клиент недоволен покупкой (даже без слов «брак»/«возврат»:
  // «сапасы нашар», «аяқты жауратады»). Бот просит подробности и фото,
  // диалог — менеджеру, склад ставит задачу «Обращение №…».
  if (result.complaint) {
    const lastIn = [...tail].reverse().find((m) => m.direction === 'INBOUND') ?? last;
    await startComplaint(db, { conversationId, messageId: lastIn.id, source: 'chat', canReply: true });
    if (last.providerMessageId && conversation.phoneNumber) {
      await markWhatsAppRead(db, { phoneNumberRowId: conversation.phoneNumber.id, providerMessageId: last.providerMessageId }).catch(() => undefined);
    }
    await autoAssignConversation(db, { companyId, conversationId }).catch((error) => console.error('[crm] авто-распределение:', (error as Error).message));
    console.log(`[ai] ${conversationId}: жалоба на покупку — обращение в Сенім`);
    return;
  }

  // ── Пишет не покупатель ────────────────────
  // Маркетплейс, реклама, поставщик: короткое «передам руководству», сделку
  // убираем с доски продаж, диалог — людям.
  if (result.partner) {
    const outcome = await sendAsAssistant(db, conversationId, partnerReply(result.partner.lang), { partner: true }, after);
    if (outcome === 'sent' && last.providerMessageId && conversation.phoneNumber) {
      await markWhatsAppRead(db, { phoneNumberRowId: conversation.phoneNumber.id, providerMessageId: last.providerMessageId });
    }
    await db.deal.updateMany({
      where: { conversationId, archivedAt: null, stage: { kind: 'NEW' }, assigneeId: null },
      data: { archivedAt: new Date(), archiveReason: 'b2b' },
    });
    await handOff(db, conversationId, 'Пишет не покупатель: предложение о сотрудничестве, рекламе или услугах — бот не стал рассказывать про товары, диалог передан людям.', { partner: true });
    console.log(`[ai] ${conversationId}: не покупатель — передано людям`);
    return;
  }

  // ── Клиент готов купить ────────────────────
  if (result.order) {
    await handleOrder(db, { conversationId, result, after, lastProviderMessageId: last.providerMessageId, phoneNumberRowId: conversation.phoneNumber?.id ?? null, orderStageMap: company.orderStageMap });
    return;
  }

  if (result.needsHuman || !result.answer) {
    // Клиент не должен ждать в тишине: коротко — «понял, передаю менеджеру».
    await ackHandOff(db, conversationId, clientSample, result.understanding?.lang, after);
    await handOff(
      db,
      conversationId,
      (result.humanRequest
        ? 'Клиент просит менеджера или звонок — диалог передан менеджеру'
        : result.managerOnly
        ? 'Ассистент передал диалог менеджеру: возврат, обмен, брак или оплата — решает менеджер'
        : result.confidence === 0 && result.topScore === 0
        ? 'Ассистент передал диалог менеджеру: в базе знаний нет ответа на этот вопрос'
        : `Ассистент передал диалог менеджеру: уверенность ${result.confidence}% при пороге ${config.confidenceThreshold}%`)
        // Что бот успел узнать — менеджеру не нужно переспрашивать.
        + (result.lead && leadStarted(result.lead) ? `\nЗаявка: ${leadLines(result.lead).join('; ')}` : ''),
      { topScore: result.topScore, modelConfidence: result.modelConfidence },
    );
    console.log(`[ai] ${conversationId}: передано менеджеру (${result.confidence}%)`);
    return;
  }

  // ── Отправка, при необходимости частями ────
  const parts = config.splitReplies ? splitReply(result.answer, config.splitMaxChars) : [result.answer];
  const meta = {
    confidence: result.confidence,
    topScore: result.topScore,
    sources: [...new Set(result.hits.slice(0, 3).map((h) => h.documentTitle))],
    usage: result.usage,
  };

  let sentCount = 0;
  for (const [index, part] of parts.entries()) {
    if (index > 0) await sleep(typingDelayMs(part));
    const outcome = await sendAsAssistant(db, conversationId, part, {
      ...(index === 0 ? meta : {}),
      ...(parts.length > 1 ? { part: index + 1, of: parts.length } : {}),
    }, after);
    if (outcome !== 'sent') {
      // WhatsApp не принял — диалог человеку, с причиной и неотправленным остатком.
      if (typeof outcome === 'object') {
        await handOff(
          db,
          conversationId,
          `Ассистент подготовил ответ, но WhatsApp его не принял: ${outcome.reason} Диалог передан менеджеру.`,
          { draft: parts.slice(index).join('\n\n'), error: outcome.error },
        );
        console.error(`[ai] ${conversationId}: отправка не удалась —`, outcome.error);
        return;
      }
      // 'skipped': менеджер забрал диалог или закрылось окно — остальные части не шлём.
      break;
    }
    sentCount += 1;
    // Клиент видит синие галочки: его сообщение прочитано и на него ответили.
    if (index === 0 && last.providerMessageId && conversation.phoneNumber) {
      await markWhatsAppRead(db, { phoneNumberRowId: conversation.phoneNumber.id, providerMessageId: last.providerMessageId });
    }
  }

  // Подобранные модели — фотографиями, как показал бы продавец.
  if (sentCount === parts.length && result.photos?.length) {
    await sendPhotos(db, conversationId, result.photos);
  }

  // Возврат, обмен, брак: условия бот назвал, а решение — за менеджером.
  if (result.managerOnly && sentCount > 0) {
    await handOff(db, conversationId, 'Возврат, обмен, брак или оплата: ассистент ответил клиенту, дальше — менеджер', { topScore: result.topScore });
    console.log(`[ai] ${conversationId}: возврат/обмен — ответ отправлен и передано менеджеру`);
    return;
  }

  console.log(`[ai] ${conversationId}: ответ отправлен (${result.confidence}%, частей ${sentCount}/${parts.length})`);
}

/**
 * Бот собрал заявку: имя, модель, размер, город, получение, оплата.
 * Клиенту — «передаю менеджеру», в сделку — товар, сумма, заявка, этап
 * «Ждем оплату»; менеджеру — готовая сводка с наличием по магазинам.
 * Резерв бот не ставит — это решает менеджер.
 */
async function handleOrder(
  db: Db,
  input: { conversationId: string; result: AnswerResult; after: Date; lastProviderMessageId: string | null; phoneNumberRowId: string | null; orderStageMap: unknown },
) {
  const { conversationId, result } = input;
  const order = result.order!;

  const outcome = await sendAsAssistant(db, conversationId, orderConfirmation(order.lang), { orderConfirm: true }, input.after);
  if (outcome === 'skipped' && (await newerInbound(db, conversationId, input.after))) return;
  if (outcome === 'sent' && input.lastProviderMessageId && input.phoneNumberRowId) {
    await markWhatsAppRead(db, { phoneNumberRowId: input.phoneNumberRowId, providerMessageId: input.lastProviderMessageId });
  }

  // В сделку — что выбрал клиент; сумму и товар менеджер поправит при оформлении.
  const deal = await db.deal.findFirst({
    where: { conversationId, archivedAt: null, stage: { kind: { notIn: ['WON', 'LOST'] } } },
    orderBy: { createdAt: 'desc' },
  });
  let moved = false;
  if (deal) {
    await db.deal.updateMany({
      where: { id: deal.id },
      data: {
        ...(order.product && !deal.product ? { product: order.product.slice(0, 300) } : {}),
        ...(order.amount && !deal.amount ? { amount: order.amount } : {}),
        ...(order.comment && !deal.comment ? { comment: order.comment.slice(0, 2000) } : {}),
      },
    });
    await db.dealEvent.create({
      data: { dealId: deal.id, type: 'note', text: `Бот собрал заявку.\n${order.summary}` } as never,
    });
    moved = await moveLeadReady(db, deal.id, input.orderStageMap).catch((e) => {
      console.warn(`[ai] ${conversationId}: этап «Ждем оплату» не поставлен:`, e);
      return false;
    });
  }

  await handOff(db, conversationId, `🛒 Заявка собрана — клиент готов купить, диалог передан менеджеру.\n${order.summary}`, {
    order: { summary: order.summary, product: order.product, amount: order.amount, comment: order.comment },
  });
  console.log(`[ai] ${conversationId}: заявка собрана — передано менеджеру${moved ? ', этап «Ждем оплату»' : ''}`);
}

/** Фото моделей из каталога: скачиваем со склада и отправляем с подписью. Сбой фото — не повод звать менеджера. */
async function sendPhotos(db: Db, conversationId: string, photos: Array<{ url: string; caption: string }>) {
  const conversation = await db.conversation.findFirst({ where: { id: conversationId }, include: { customer: true, phoneNumber: true } });
  if (!conversation?.phoneNumber || conversation.mode !== 'AI' || !isWindowOpen(conversation.windowExpiresAt)) return;
  for (const photo of photos.slice(0, 3)) {
    try {
      await assertPublicUrl(photo.url);
      const res = await fetch(photo.url, { signal: AbortSignal.timeout(20_000), redirect: 'error' });
      const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
      if (!res.ok || !/^image\/(jpeg|png)$/.test(type)) continue;
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length === 0 || data.length > 5 * 1024 * 1024) continue;
      await sleep(800);
      const sent = await sendWhatsAppMedia(db, {
        phoneNumberRowId: conversation.phoneNumber.id,
        to: conversation.customer.waId,
        kind: 'image',
        data,
        mimeType: type,
        caption: photo.caption.slice(0, 1000),
      });
      await db.message.create({
        data: {
          conversationId,
          direction: 'OUTBOUND',
          authorType: 'AI',
          type: 'IMAGE',
          text: photo.caption,
          mediaMimeType: type,
          providerMessageId: sent.providerMessageId,
          status: 'SENT',
          sentAt: new Date(),
          metadata: { mediaId: sent.mediaId, catalogPhoto: true },
        } as never,
      });
    } catch (error) {
      console.warn(`[ai] ${conversationId}: фото модели не отправлено —`, (error as Error).message.slice(0, 200));
    }
  }
}

const ATTACHMENT_REASON: Record<string, string> = {
  AUDIO: 'Клиент прислал голосовое, ассистент его не расшифровал — передано менеджеру',
  IMAGE: 'Клиент прислал фото — ассистент не видит изображения, передано менеджеру',
  VIDEO: 'Клиент прислал видео — передано менеджеру',
  DOCUMENT: 'Клиент прислал файл — передано менеджеру',
  LOCATION: 'Клиент прислал геолокацию — передано менеджеру',
};

/**
 * Отправить текст от имени ассистента. Всё проверяется непосредственно
 * перед отправкой: генерация и паузы между частями занимают время, за
 * которое менеджер мог забрать диалог, а окно 24 часа — закрыться.
 */
async function sendAsAssistant(
  db: Db,
  conversationId: string,
  text: string,
  metadata: Record<string, unknown>,
  /** Ответ на сообщения до этого момента; клиент написал позже — не шлём. */
  after?: Date,
): Promise<'sent' | 'skipped' | { reason: string; error: string }> {
  if (after && (await newerInbound(db, conversationId, after))) return 'skipped';
  const conversation = await db.conversation.findFirst({
    where: { id: conversationId },
    include: { customer: true, phoneNumber: true },
  });
  if (!conversation || conversation.mode !== 'AI') return 'skipped';
  if (!conversation.phoneNumber || conversation.phoneNumber.status === 'DISCONNECTED') return 'skipped';
  if (!isWindowOpen(conversation.windowExpiresAt)) return 'skipped';

  let sent: { providerMessageId: string };
  try {
    // Лимиты и временные сбои Meta — пара повторов прямо здесь. Повтор всей
    // задачи заново генерировал бы ответ и тратил запросы к модели.
    sent = await sendWhatsAppText(db, {
      phoneNumberRowId: conversation.phoneNumber.id,
      to: conversation.customer.waId,
      text,
      retries: 2,
    });
  } catch (error) {
    return { reason: sendErrorText(error), error: (error as Error).message.slice(0, 300) };
  }

  const now = new Date();
  await db.message.create({
    data: {
      conversationId,
      direction: 'OUTBOUND',
      authorType: 'AI',
      type: 'TEXT',
      text,
      providerMessageId: sent.providerMessageId,
      status: 'SENT',
      sentAt: now,
      metadata,
    } as never,
  });
  await db.conversation.updateMany({ where: { id: conversationId }, data: { lastMessageAt: now } });
  return 'sent';
}

/** Сколько бот молчит после сообщения менеджера. */
const MANAGER_PAUSE_MS = (Number(process.env.MANAGER_PAUSE_MIN) || 30) * 60_000;

/**
 * Пока бот думал, разговор ушёл вперёд: клиент дописал (ответит более свежая
 * задача) или ответил менеджер (тогда бот не встревает вовсе).
 */
async function newerInbound(db: Db, conversationId: string, after: Date) {
  const newer = await db.message.findFirst({
    where: {
      conversationId,
      createdAt: { gt: after },
      OR: [{ direction: 'INBOUND' }, { direction: 'OUTBOUND', authorType: 'MANAGER' }],
    },
    select: { id: true },
  });
  return !!newer;
}

/**
 * «Понял вас! Передаю менеджеру» — перед тем как отдать диалог человеку.
 * Один раз на передачу: после handOff диалог у людей и бот больше не пишет.
 * Менеджер уже в чате или клиент дописал — не шлём.
 */
async function ackHandOff(db: Db, conversationId: string, sample: string, guess?: 'ru' | 'kk', after?: Date) {
  try {
    await sendAsAssistant(db, conversationId, handoffAck(sample, guess), { handoffAck: true }, after);
  } catch (error) {
    console.warn(`[ai] ${conversationId}: «передаю менеджеру» не ушло —`, (error as Error).message);
  }
}

/** Диалог — менеджеру, с понятной пометкой в ленте. Повторно не помечаем. */
async function handOff(db: Db, conversationId: string, text: string, metadata: Record<string, unknown>) {
  const { count } = await db.conversation.updateMany({
    where: { id: conversationId, mode: 'AI' },
    data: { mode: 'HUMAN' },
  });
  if (count === 0) return;
  await db.message.create({
    data: {
      conversationId,
      direction: 'OUTBOUND',
      authorType: 'SYSTEM',
      text,
      status: 'SENT',
      sentAt: new Date(),
      // handoff — для уведомлений: «бот передал клиента, нужен менеджер».
      metadata: { ...metadata, handoff: true },
    } as never,
  });
  // Бот отдал диалог — следующему по очереди менеджеру на смене.
  const conversation = await db.conversation.findFirst({ where: { id: conversationId }, select: { companyId: true } });
  if (conversation) {
    await autoAssignConversation(db, { companyId: conversation.companyId, conversationId }).catch((error) =>
      console.error('[crm] авто-распределение:', (error as Error).message),
    );
  }
}

/**
 * Вне графика: если задан текст — отправить его один раз (не чаще раза
 * в 12 часов на диалог). Диалог остаётся у ассистента: когда клиент
 * напишет в рабочее время, ассистент ответит как обычно.
 */
async function sendOffHoursNotice(db: Db, conversation: { id: string }, text: string) {
  if (!text.trim()) return;
  const recent = await db.message.findFirst({
    where: {
      conversationId: conversation.id,
      authorType: 'AI',
      createdAt: { gt: new Date(Date.now() - OFF_HOURS_REPEAT_MS) },
      metadata: { path: ['offHours'], equals: true },
    },
    select: { id: true },
  });
  if (recent) return;
  await sendAsAssistant(db, conversation.id, text.trim(), { offHours: true });
}

/**
 * Скачать голосовое и записать расшифровку в text. Сбой помечается в
 * metadata (transcribed: false), чтобы повтор задачи не тратил запросы
 * впустую, — и ассистент передаёт диалог менеджеру.
 */
/**
 * Посмотреть фото клиента: скачать из WhatsApp и описать товар. Описание
 * хранится в сообщении (photoText) — второй раз за то же фото не платим,
 * и менеджер видит, что бот разглядел. Не вышло — null: фото уйдёт менеджеру.
 */
async function seePhoto(
  db: Db,
  messageId: string,
  mediaId: string,
  encryptedToken: string | undefined,
  bill: { companyId: string; conversationId: string; choice: AIChoice },
): Promise<string | null> {
  let accessToken: string | null = null;
  try {
    accessToken = encryptedToken ? decryptSecret(encryptedToken) : null;
  } catch {
    accessToken = null;
  }
  try {
    const media = await getProvider().downloadMedia({ mediaId, accessToken });
    const result = await describePhoto(media.data, media.mimeType, bill.choice);
    await recordUsage(bill.companyId, 'photo', {
      provider: billingProvider(bill.choice),
      model: bill.choice.model,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
    }, bill.conversationId);
    const text = result.text.replace(/\s+/g, ' ').trim().slice(0, 500);
    const message = await db.message.findFirst({ where: { id: messageId }, select: { metadata: true } });
    await db.message.updateMany({
      where: { id: messageId },
      data: { metadata: { ...((message?.metadata ?? {}) as object), photoText: text } },
    });
    console.log(`[photo] ${messageId}: ${text ? `разглядел — ${text.slice(0, 80)}` : 'товара не видно'}`);
    return text || null;
  } catch (error) {
    console.error(`[photo] ${messageId}: не разглядел —`, (error as Error).message.slice(0, 300));
    return null;
  }
}

async function transcribeVoice(
  db: Db,
  messageId: string,
  mediaId: string,
  encryptedToken: string | undefined,
  bill: { companyId: string; conversationId: string; choice: AIChoice },
): Promise<string | null> {
  let accessToken: string | null = null;
  try {
    accessToken = encryptedToken ? decryptSecret(encryptedToken) : null;
  } catch {
    accessToken = null;
  }

  try {
    const media = await getProvider().downloadMedia({ mediaId, accessToken });
    const text = (await transcribeAudio(media.data, media.mimeType, bill.choice)).slice(0, 4000);
    await recordUsage(bill.companyId, 'voice', {
      provider: billingProvider(bill.choice),
      model: bill.choice.model,
      audioSeconds: estimateAudioSeconds(media.data.length),
    }, bill.conversationId);
    await db.message.updateMany({
      where: { id: messageId },
      data: {
        text: text || null,
        mediaMimeType: media.mimeType,
        metadata: { mediaId, transcribed: Boolean(text), voiceBytes: media.data.length },
      },
    });
    console.log(`[voice] ${messageId}: ${text ? `расшифровано, ${text.length} симв.` : 'речи не слышно'}`);
    return text || null;
  } catch (error) {
    const reason = (error as Error).message.slice(0, 300);
    console.error(`[voice] ${messageId}: не расшифровано —`, reason);
    await db.message.updateMany({
      where: { id: messageId },
      data: { metadata: { mediaId, transcribed: false, transcribeError: reason } },
    });
    return null;
  }
}

/**
 * Ответ так и не получился после всех повторов (ключ, модель, сбой у
 * провайдера). Раньше диалог оставался «у бота» и клиент ждал вечно —
 * теперь он сразу уходит менеджеру с понятной причиной, а в панели
 * загорается плашка «ИИ не работает».
 */
export async function aiReplyFailed({ companyId, conversationId }: AiReplyJob, error: Error) {
  const db = forCompany(prisma, companyId);
  const config = await db.aIConfiguration.findFirst();
  const reason = aiErrorReason(error.message, config?.aiModel ?? null);
  await db.aIConfiguration.updateMany({ data: { lastErrorAt: new Date(), lastError: reason } });
  const recent = await db.message.findMany({
    where: { conversationId, direction: 'INBOUND' }, orderBy: { createdAt: 'desc' }, take: 5, select: { text: true },
  });
  await ackHandOff(db, conversationId, recent.map((m) => m.text ?? '').reverse().join('\n'));
  await handOff(db, conversationId, `Ассистент не смог ответить: ${reason}. Диалог передан менеджеру.`, { aiError: reason });
  console.error(`[ai] ${conversationId}: сбой ИИ после повторов (${reason}) — передано менеджеру`);
}
