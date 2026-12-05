-- Сообщения клиенту при смене статуса заказа в складе.
ALTER TABLE "companies" ADD COLUMN "orderNotify" JSONB;
ALTER TABLE "shop_orders" ADD COLUMN "notified" TEXT[] DEFAULT ARRAY[]::TEXT[];
