-- The API uses BYPASSRLS. Tenant context alone must never grant credential access.
CREATE POLICY setup_backend_only ON "user_password_setup_tokens"
    AS RESTRICTIVE FOR ALL USING (false) WITH CHECK (false);
