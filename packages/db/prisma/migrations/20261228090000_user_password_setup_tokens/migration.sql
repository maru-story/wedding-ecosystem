CREATE TABLE "user_password_setup_tokens" (
    "id" UUID PRIMARY KEY,
    "user_id" UUID NOT NULL CONSTRAINT "user_password_setup_tokens_user_id_key" UNIQUE REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "tenant_id" UUID NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "token_hash" CHAR(64) NOT NULL,
    "initial_password_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "used_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL
);
CREATE INDEX "user_password_setup_tokens_tenant_id_idx" ON "user_password_setup_tokens" ("tenant_id");

ALTER TABLE "user_password_setup_tokens" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_password_setup_tokens" FORCE ROW LEVEL SECURITY;
CREATE POLICY setup_tenant ON "user_password_setup_tokens" FOR SELECT
    USING (tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid));
