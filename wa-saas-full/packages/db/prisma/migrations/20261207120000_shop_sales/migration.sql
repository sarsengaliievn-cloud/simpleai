-- Продажи на кассе магазина: по телефону покупателя — клиент из WhatsApp.
CREATE TABLE "shop_sales" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "externalId" TEXT NOT NULL,
    "receipt" TEXT,
    "phone" TEXT NOT NULL,
    "phoneKey" TEXT NOT NULL,
    "clientName" TEXT,
    "customerId" UUID,
    "dealId" UUID,
    "status" TEXT NOT NULL DEFAULT 'completed',
    "items" JSONB NOT NULL,
    "total" INTEGER NOT NULL DEFAULT 0,
    "storeName" TEXT,
    "sellerName" TEXT,
    "soldAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shop_sales_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "shop_sales_companyId_externalId_key" ON "shop_sales"("companyId", "externalId");
CREATE INDEX "shop_sales_companyId_soldAt_idx" ON "shop_sales"("companyId", "soldAt");
CREATE INDEX "shop_sales_companyId_customerId_soldAt_idx" ON "shop_sales"("companyId", "customerId", "soldAt");

ALTER TABLE "shop_sales" ADD CONSTRAINT "shop_sales_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shop_sales" ADD CONSTRAINT "shop_sales_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
