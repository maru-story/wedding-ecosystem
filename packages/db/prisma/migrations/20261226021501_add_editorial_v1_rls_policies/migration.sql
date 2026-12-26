-- Row-Level Security (RLS) Policies for Editorial v1 Additive Tables (MAR-5)
-- Enables and forces RLS on all four new tables introduced in Fase 1.1:
--   - invitation_designs (tenant-scoped via tenant_id)
--   - scanner_accesses   (tenant-scoped via tenant_id)
--   - orders             (permanent payment ledger; nullable tenant_id pre-provisioning)
--   - quiz_sessions      (pre-auth funnel; deny direct writes, tenant-scoped SELECT post-conversion)
--
-- Notes:
--   - Uses (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
--     so unset or empty session settings safely resolve to NULL (deny) without raising 22P02,
--     and PostgreSQL evaluates the setting once per statement (InitPlan optimization).
--   - Policies omit Supabase-specific role clauses (TO anon/authenticated) so migrations remain
--     portable across local/CI PostgreSQL 16 and Supabase (where PUBLIC covers anon & authenticated,
--     while postgres / service_role bypass RLS via BYPASSRLS).

-- ═══════════════════════════════════════════════════════════════════════════════
-- ENABLE & FORCE RLS ON ALL NEW TABLES
-- ═══════════════════════════════════════════════════════════════════════════════

ALTER TABLE "invitation_designs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "scanner_accesses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "quiz_sessions" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "invitation_designs" FORCE ROW LEVEL SECURITY;
ALTER TABLE "scanner_accesses" FORCE ROW LEVEL SECURITY;
ALTER TABLE "orders" FORCE ROW LEVEL SECURITY;
ALTER TABLE "quiz_sessions" FORCE ROW LEVEL SECURITY;

-- ═══════════════════════════════════════════════════════════════════════════════
-- TENANT-SCOPED POLICIES: invitation_designs
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE POLICY "invitation_designs_tenant_isolation_select" ON "invitation_designs"
  FOR SELECT
  USING (
    tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  );

CREATE POLICY "invitation_designs_tenant_isolation_insert" ON "invitation_designs"
  FOR INSERT
  WITH CHECK (
    tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  );

CREATE POLICY "invitation_designs_tenant_isolation_update" ON "invitation_designs"
  FOR UPDATE
  USING (
    tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  )
  WITH CHECK (
    tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  );

CREATE POLICY "invitation_designs_tenant_isolation_delete" ON "invitation_designs"
  FOR DELETE
  USING (
    tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  );

-- ═══════════════════════════════════════════════════════════════════════════════
-- TENANT-SCOPED POLICIES: scanner_accesses
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE POLICY "scanner_accesses_tenant_isolation_select" ON "scanner_accesses"
  FOR SELECT
  USING (
    tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  );

CREATE POLICY "scanner_accesses_tenant_isolation_insert" ON "scanner_accesses"
  FOR INSERT
  WITH CHECK (
    tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  );

CREATE POLICY "scanner_accesses_tenant_isolation_update" ON "scanner_accesses"
  FOR UPDATE
  USING (
    tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  )
  WITH CHECK (
    tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  );

CREATE POLICY "scanner_accesses_tenant_isolation_delete" ON "scanner_accesses"
  FOR DELETE
  USING (
    tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  );

-- ═══════════════════════════════════════════════════════════════════════════════
-- TENANT-SCOPED + IMMUTABLE LEDGER POLICIES: orders
-- Pre-provisioning orders (tenant_id IS NULL) are managed exclusively via
-- backend service connections (BYPASSRLS). Tenant-scoped roles can only read,
-- insert, or update rows matching their own non-null tenant_id and can never
-- delete permanent ledger records.
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE POLICY "orders_tenant_isolation_select" ON "orders"
  FOR SELECT
  USING (
    tenant_id IS NOT NULL
    AND tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  );

CREATE POLICY "orders_tenant_isolation_insert" ON "orders"
  FOR INSERT
  WITH CHECK (
    tenant_id IS NOT NULL
    AND tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  );

CREATE POLICY "orders_tenant_isolation_update" ON "orders"
  FOR UPDATE
  USING (
    tenant_id IS NOT NULL
    AND tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  )
  WITH CHECK (
    tenant_id IS NOT NULL
    AND tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  );

CREATE POLICY "orders_deny_delete" ON "orders"
  FOR DELETE
  USING (false);

-- ═══════════════════════════════════════════════════════════════════════════════
-- PRE-AUTH ISOLATION POLICIES: quiz_sessions
-- Pre-pay quiz sessions are owned and mutated exclusively by packages/api via
-- backend service connections (BYPASSRLS). Direct writes by non-bypass roles
-- (e.g. PostgREST anon/authenticated) are explicitly denied; SELECT is only
-- permitted after conversion for the owning tenant.
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE POLICY "quiz_sessions_tenant_isolation_select" ON "quiz_sessions"
  FOR SELECT
  USING (
    tenant_id IS NOT NULL
    AND tenant_id = (SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  );

CREATE POLICY "quiz_sessions_deny_direct_insert" ON "quiz_sessions"
  FOR INSERT
  WITH CHECK (false);

CREATE POLICY "quiz_sessions_deny_direct_update" ON "quiz_sessions"
  FOR UPDATE
  USING (false)
  WITH CHECK (false);

CREATE POLICY "quiz_sessions_deny_direct_delete" ON "quiz_sessions"
  FOR DELETE
  USING (false);
