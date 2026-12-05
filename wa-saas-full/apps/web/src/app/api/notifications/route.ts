import { prisma } from '@wa/db';
import { requireCompany } from '@/lib/session';
import { normalizePrefs, type NotifyItem } from '@/lib/notify';

export const dynamic = 'force-dynamic';

const ATTACH: Record<string, string> = {
  IMAGE: '📷 Фото', VIDEO: '🎥 Видео', AUDIO: '🎤 Голосовое', DOCUMENT: '📄 Файл', LOCATION: '📍 Геолокация', UNSUPPORTED: 'Стикер или реакция',
};

/** Больше 10 минут назад не смотрим: после сна ноутбука не нужен залп из сотни звуков. */
const MAX_LOOKBACK_MS = 10 * 60_000;

/**
 * Что нового для этого сотрудника с момента `since`: сообщения клиентов и
 * передачи от бота. Менеджер видит только своих клиентов — как в «Диалогах».
 * Без `since` — только настройки и время сервера, с которого начать.
 */
export async function GET(request: Request) {
  const { db, ownConversations, membership } = await requireCompany();
  const row = await prisma.membership.findUnique({ where: { id: membership.id }, select: { notifyPrefs: true } });
  const prefs = normalizePrefs(row?.notifyPrefs);
  const now = new Date();

  const sinceRaw = new URL(request.url).searchParams.get('since');
  const sinceMs = sinceRaw ? Date.parse(sinceRaw) : NaN;
  if (!Number.isFinite(sinceMs)) return Response.json({ now: now.toISOString(), prefs, items: [] });
  const since = new Date(Math.max(sinceMs, now.getTime() - MAX_LOOKBACK_MS));

  const rows = await db.message.findMany({
    where: {
      createdAt: { gt: since, lte: now },
      conversation: { ...ownConversations, ...(prefs.scope === 'manager' ? { mode: 'HUMAN' } : {}) },
      OR: [
        { direction: 'INBOUND' },
        { authorType: 'SYSTEM', metadata: { path: ['handoff'], equals: true } },
      ],
    },
    orderBy: { createdAt: 'asc' },
    take: 30,
    select: {
      id: true, conversationId: true, direction: true, type: true, text: true, createdAt: true,
      conversation: { select: { customer: { select: { name: true, phone: true, waId: true } } } },
    },
  });

  const items: NotifyItem[] = rows.map((m) => {
    const c = m.conversation.customer;
    const handoff = m.direction !== 'INBOUND';
    const text = (m.text ?? '').replace(/\s+/g, ' ').trim();
    return {
      id: m.id,
      conversationId: m.conversationId,
      kind: handoff ? 'handoff' : 'message',
      customerName: c.name?.trim() || c.phone || `+${c.waId}`,
      preview: (handoff ? text.replace(/^🛒\s*/, '') : text || ATTACH[m.type] || 'Сообщение').slice(0, 140),
      at: m.createdAt.toISOString(),
    };
  });
  // Последнее время, до которого просмотрели: следующий запрос начнёт с него.
  const until = rows.length === 30 ? rows.at(-1)!.createdAt : now;
  return Response.json({ now: until.toISOString(), prefs, items });
}

/** Сохранить настройки уведомлений сотрудника. */
export async function PUT(request: Request) {
  const { membership } = await requireCompany();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Некорректный запрос' }, { status: 400 });
  }
  const prefs = normalizePrefs(body);
  await prisma.membership.update({ where: { id: membership.id }, data: { notifyPrefs: prefs } });
  return Response.json({ ok: true, prefs });
}
