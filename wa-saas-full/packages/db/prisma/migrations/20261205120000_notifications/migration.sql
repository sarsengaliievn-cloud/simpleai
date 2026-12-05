-- Уведомления о новых сообщениях: настройки сотрудника и быстрый поиск «что нового».
ALTER TABLE "memberships" ADD COLUMN "notifyPrefs" JSONB;
CREATE INDEX "messages_companyId_createdAt_idx" ON "messages"("companyId", "createdAt");
