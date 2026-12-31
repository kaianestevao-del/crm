-- Rodar UMA vez no Postgres do Railway (psql "$DATABASE_URL"), antes do push do código.
BEGIN;

-- CreateEnum
CREATE TYPE "AdEventStatus" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED');

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "adEventsDatasetId" TEXT,
ADD COLUMN     "adEventsEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "adEventsEnabledAt" TIMESTAMP(3),
ADD COLUMN     "adEventsQualifiedStageId" TEXT;

-- CreateTable
CREATE TABLE "AdClick" (
    "id" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "ctwaClid" TEXT,
    "adId" TEXT,
    "headline" TEXT,
    "sourceUrl" TEXT,
    "wabaId" TEXT,
    "clickedAt" TIMESTAMP(3) NOT NULL,
    "organizationId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,

    CONSTRAINT "AdClick_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdEvent" (
    "id" TEXT NOT NULL,
    "eventName" TEXT NOT NULL,
    "eventTime" TIMESTAMP(3) NOT NULL,
    "value" DOUBLE PRECISION,
    "paymentId" TEXT,
    "status" "AdEventStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sendAfter" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "organizationId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "adClickId" TEXT NOT NULL,

    CONSTRAINT "AdEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AdClick_organizationId_clickedAt_idx" ON "AdClick"("organizationId", "clickedAt");

-- CreateIndex
CREATE INDEX "AdClick_contactId_idx" ON "AdClick"("contactId");

-- CreateIndex
CREATE UNIQUE INDEX "AdClick_organizationId_waMessageId_key" ON "AdClick"("organizationId", "waMessageId");

-- CreateIndex
CREATE INDEX "AdEvent_organizationId_status_idx" ON "AdEvent"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "AdEvent_contactId_eventName_key" ON "AdEvent"("contactId", "eventName");

-- AddForeignKey
ALTER TABLE "AdClick" ADD CONSTRAINT "AdClick_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdClick" ADD CONSTRAINT "AdClick_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdEvent" ADD CONSTRAINT "AdEvent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdEvent" ADD CONSTRAINT "AdEvent_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdEvent" ADD CONSTRAINT "AdEvent_adClickId_fkey" FOREIGN KEY ("adClickId") REFERENCES "AdClick"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
