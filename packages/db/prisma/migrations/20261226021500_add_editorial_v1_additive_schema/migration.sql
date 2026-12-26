-- CreateEnum
CREATE TYPE "TenantKind" AS ENUM ('agency', 'couple');

-- CreateEnum
CREATE TYPE "InvitationTier" AS ENUM ('lite', 'editorial', 'signature');

-- CreateEnum
CREATE TYPE "QuizSessionStatus" AS ENUM ('draft', 'generated', 'checkout_started', 'converted', 'expired');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('pending', 'paid', 'failed', 'expired', 'refunded');

-- CreateEnum
CREATE TYPE "OrderType" AS ENUM ('new_purchase', 'upgrade');

-- AlterTable
ALTER TABLE "event_configs" ADD COLUMN     "active_until" TIMESTAMPTZ,
ADD COLUMN     "tier" "InvitationTier",
ADD COLUMN     "watermark_enabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "tenants" ADD COLUMN     "kind" "TenantKind";

-- CreateTable
CREATE TABLE "quiz_sessions" (
    "id" UUID NOT NULL,
    "status" "QuizSessionStatus" NOT NULL DEFAULT 'draft',
    "market_code" TEXT NOT NULL DEFAULT 'ID',
    "locale" TEXT NOT NULL DEFAULT 'id',
    "schema_version" TEXT NOT NULL DEFAULT '1.0.0',
    "art_direction" TEXT,
    "visual_pacing" TEXT,
    "event_format" TEXT,
    "tagline" TEXT,
    "couple_song_hint" TEXT,
    "draft_photo_key" TEXT,
    "design_tokens" JSONB,
    "tenant_id" UUID,
    "event_id" UUID,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "converted_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "quiz_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'pending',
    "order_type" "OrderType" NOT NULL DEFAULT 'new_purchase',
    "tier" "InvitationTier" NOT NULL,
    "amount_due" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'IDR',
    "market_code" TEXT NOT NULL DEFAULT 'ID',
    "locale" TEXT NOT NULL DEFAULT 'id',
    "payment_gateway" TEXT NOT NULL DEFAULT 'doku',
    "gateway_invoice_id" TEXT,
    "payment_method" TEXT,
    "raw_webhook_payload" JSONB,
    "quiz_session_id" UUID,
    "tenant_id" UUID,
    "event_id" UUID,
    "paid_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invitation_designs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "schema_version" TEXT NOT NULL DEFAULT '1.0.0',
    "art_direction" TEXT NOT NULL,
    "tokens" JSONB NOT NULL,
    "source_quiz_session_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "invitation_designs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scanner_accesses" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "pin_hash" TEXT NOT NULL,
    "valid_from" TIMESTAMPTZ NOT NULL,
    "valid_until" TIMESTAMPTZ NOT NULL,
    "is_simulation_enabled" BOOLEAN NOT NULL DEFAULT false,
    "revoked_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "scanner_accesses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "quiz_sessions_status_expires_at_idx" ON "quiz_sessions"("status", "expires_at");

-- CreateIndex
CREATE INDEX "quiz_sessions_expires_at_idx" ON "quiz_sessions"("expires_at");

-- CreateIndex
CREATE INDEX "quiz_sessions_tenant_id_idx" ON "quiz_sessions"("tenant_id");

-- CreateIndex
CREATE INDEX "quiz_sessions_event_id_idx" ON "quiz_sessions"("event_id");

-- CreateIndex
CREATE UNIQUE INDEX "orders_idempotency_key_key" ON "orders"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "orders_gateway_invoice_id_key" ON "orders"("gateway_invoice_id");

-- CreateIndex
CREATE INDEX "orders_event_id_status_idx" ON "orders"("event_id", "status");

-- CreateIndex
CREATE INDEX "orders_tenant_id_status_idx" ON "orders"("tenant_id", "status");

-- CreateIndex
CREATE INDEX "orders_quiz_session_id_idx" ON "orders"("quiz_session_id");

-- CreateIndex
CREATE INDEX "orders_created_at_idx" ON "orders"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "invitation_designs_event_id_key" ON "invitation_designs"("event_id");

-- CreateIndex
CREATE INDEX "invitation_designs_tenant_id_idx" ON "invitation_designs"("tenant_id");

-- CreateIndex
CREATE INDEX "invitation_designs_source_quiz_session_id_idx" ON "invitation_designs"("source_quiz_session_id");

-- CreateIndex
CREATE UNIQUE INDEX "scanner_accesses_token_key" ON "scanner_accesses"("token");

-- CreateIndex
CREATE INDEX "scanner_accesses_tenant_id_idx" ON "scanner_accesses"("tenant_id");

-- CreateIndex
CREATE INDEX "scanner_accesses_event_id_idx" ON "scanner_accesses"("event_id");

-- CreateIndex
CREATE INDEX "scanner_accesses_tenant_id_event_id_idx" ON "scanner_accesses"("tenant_id", "event_id");

-- CreateIndex
CREATE INDEX "scanner_accesses_valid_from_valid_until_idx" ON "scanner_accesses"("valid_from", "valid_until");

-- AddForeignKey
ALTER TABLE "quiz_sessions" ADD CONSTRAINT "quiz_sessions_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quiz_sessions" ADD CONSTRAINT "quiz_sessions_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_quiz_session_id_fkey" FOREIGN KEY ("quiz_session_id") REFERENCES "quiz_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitation_designs" ADD CONSTRAINT "invitation_designs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitation_designs" ADD CONSTRAINT "invitation_designs_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitation_designs" ADD CONSTRAINT "invitation_designs_source_quiz_session_id_fkey" FOREIGN KEY ("source_quiz_session_id") REFERENCES "quiz_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scanner_accesses" ADD CONSTRAINT "scanner_accesses_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scanner_accesses" ADD CONSTRAINT "scanner_accesses_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

