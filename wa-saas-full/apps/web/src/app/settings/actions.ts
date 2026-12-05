'use server';

import { revalidatePath } from 'next/cache';
import { prisma } from '@wa/db';
import { requireCompany } from '@/lib/session';
import { createTemplate, deleteTemplate, syncTemplates, TemplateError, SHOP_STATUSES, normalizeOrderNotify, NOTIFY_STATUSES, NOTIFY_STATUS_LABEL } from '@wa/core';

export async function saveCompany(formData: FormData) {
  const { company, db } = await requireCompany('settings:manage');

  const data = {
    name: String(formData.get('name') ?? '').trim() || company.name,
    city: String(formData.get('city') ?? '').trim() || null,
    country: String(formData.get('country') ?? '').trim() || null,
    website: String(formData.get('website') ?? '').trim() || null,
    description: String(formData.get('description') ?? '').trim() || null,
  };

  // Company не входит в tenant-модели (это и есть сам арендатор),
  // поэтому обновляем напрямую, но строго по своему id.
  await prisma.company.update({ where: { id: company.id }, data });

  await db.auditLog.create({
    data: { action: 'company.updated', entityType: 'Company', entityId: company.id } as never,
  });

  revalidatePath('/settings');
}

/* ── Быстрые ответы ─────────────────────────────────────────── */

export async function addQuickReply(formData: FormData) {
  const { db } = await requireCompany('settings:manage');
  const title = String(formData.get('title') ?? '').trim().slice(0, 60);
  const text = String(formData.get('text') ?? '').trim().slice(0, 4000);
  if (!title || !text) return;
  const count = await db.quickReply.count();
  if (count >= 50) return;
  await db.quickReply.create({ data: { title, text, position: count } as never });
  revalidatePath('/settings');
  revalidatePath('/conversations');
}

export async function deleteQuickReply(formData: FormData) {
  const { db } = await requireCompany('settings:manage');
  const id = String(formData.get('id') ?? '');
  await db.quickReply.deleteMany({ where: { id } });
  revalidatePath('/settings');
  revalidatePath('/conversations');
}

/* ── Шаблоны WhatsApp ───────────────────────────────────────── */

export type TemplateResult = { ok: true; status: string } | { ok: false; error: string };

/** Создать шаблон и отправить на проверку в Meta. */
export async function createTemplateAction(input: { title: string; text: string; category: string; language: string }): Promise<TemplateResult> {
  const { db, user } = await requireCompany('settings:manage');
  try {
    const row = await createTemplate(db, {
      title: String(input.title ?? ''),
      text: String(input.text ?? ''),
      category: input.category === 'UTILITY' ? 'UTILITY' : 'MARKETING',
      language: input.language === 'kk' ? 'kk' : 'ru',
    });
    await db.auditLog.create({
      data: { action: 'template.created', actorUserId: user.id, entityType: 'MessageTemplate', entityId: row.id, metadata: { name: row.name } } as never,
    });
    revalidatePath('/settings');
    revalidatePath('/conversations');
    return { ok: true, status: row.status };
  } catch (error) {
    return { ok: false, error: error instanceof TemplateError ? error.message : 'Не удалось создать шаблон' };
  }
}

export async function deleteTemplateAction(id: string) {
  const { db } = await requireCompany('settings:manage');
  await deleteTemplate(db, String(id)).catch(() => {});
  revalidatePath('/settings');
  revalidatePath('/conversations');
}

/** Проверить статусы в Meta: одобрен или отклонён. */
export async function syncTemplatesAction(): Promise<{ ok: boolean; error?: string }> {
  const { db } = await requireCompany('settings:manage');
  try {
    await syncTemplates(db);
  } catch (error) {
    return { ok: false, error: error instanceof TemplateError ? error.message : 'Не удалось проверить статусы' };
  }
  revalidatePath('/settings');
  revalidatePath('/conversations');
  return { ok: true };
}

/* ── Склад: интернет-заказы ─────────────────────────────────── */

/**
 * Новый ключ, с которым склад присылает заказы. В базе — только SHA-256,
 * сам ключ показывается один раз; старый перестаёт работать сразу.
 */
export async function createOrderHookAction(): Promise<{ ok: true; key: string } | { ok: false; error: string }> {
  const { company, db } = await requireCompany('settings:manage');
  const { randomBytes, createHash } = await import('node:crypto');
  const key = `sb_${randomBytes(24).toString('base64url')}`;
  await prisma.company.update({ where: { id: company.id }, data: { orderHookHash: createHash('sha256').update(key).digest('hex') } });
  await db.auditLog.create({ data: { action: 'sklad.key.created', entityType: 'Company', entityId: company.id } as never });
  revalidatePath('/settings');
  return { ok: true, key };
}

export async function disableOrderHookAction() {
  const { company, db } = await requireCompany('settings:manage');
  await prisma.company.update({ where: { id: company.id }, data: { orderHookHash: null } });
  await db.auditLog.create({ data: { action: 'sklad.key.removed', entityType: 'Company', entityId: company.id } as never });
  revalidatePath('/settings');
}

/** Какой статус заказа на какой этап воронки ведёт. */
export async function saveOrderStageMapAction(formData: FormData) {
  const { company, db } = await requireCompany('settings:manage');
  const ids = new Set((await db.pipelineStage.findMany({ select: { id: true } })).map((s) => s.id));
  const map: Record<string, string> = {};
  for (const status of SHOP_STATUSES) {
    const v = String(formData.get(`st_${status}`) ?? '');
    if (v === 'none' || ids.has(v)) map[status] = v;
  }
  await prisma.company.update({ where: { id: company.id }, data: { orderStageMap: map } });
  await db.auditLog.create({ data: { action: 'sklad.stages.updated', entityType: 'Company', entityId: company.id } as never });
  revalidatePath('/settings');
}

/** Сообщения клиенту при смене статуса заказа: вкл/выкл, тексты, шаблон на случай закрытого окна. */
export async function saveOrderNotifyAction(raw: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const { company, db } = await requireCompany('settings:manage');
  const settings = normalizeOrderNotify(raw);
  const ids = new Set((await db.messageTemplate.findMany({ select: { id: true } })).map((t) => t.id));
  for (const st of NOTIFY_STATUSES) {
    if (settings[st].templateId && !ids.has(settings[st].templateId!)) settings[st].templateId = null;
    if (settings[st].enabled && !settings[st].ru.trim() && !settings[st].kk.trim()) {
      return { ok: false, error: `Текст для статуса «${NOTIFY_STATUS_LABEL[st]}» пустой` };
    }
  }
  await prisma.company.update({ where: { id: company.id }, data: { orderNotify: settings } });
  await db.auditLog.create({ data: { action: 'sklad.notify.updated', entityType: 'Company', entityId: company.id } as never });
  revalidatePath('/settings');
  return { ok: true };
}
