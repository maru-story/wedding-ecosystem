import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  Prisma,
  TenantKind,
  InvitationTier,
  QuizSessionStatus,
  OrderStatus,
  OrderType,
  SectionType,
  PlanType,
  UserRole,
  EventStatus,
} from '@prisma/client';

const DB_INDEX_SOURCE = fs.readFileSync(path.resolve(__dirname, './index.ts'), 'utf-8');

const MIGRATIONS_DIR = path.resolve(__dirname, '../prisma/migrations');
const ADDITIVE_SCHEMA_SQL = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '20261226021500_add_editorial_v1_additive_schema/migration.sql'),
  'utf-8'
);
const RLS_SQL = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '20261226021501_add_editorial_v1_rls_policies/migration.sql'),
  'utf-8'
);

function stripSqlComments(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
}

describe('MAR-5 Editorial v1 Additive Schema & RLS Contract', () => {
  describe('Generated Prisma Client exports', () => {
    it('re-exports generated Prisma types and enums from @wedding/db entrypoint', () => {
      expect(DB_INDEX_SOURCE).toContain("export * from '@prisma/client';");
    });

    it('exports all five new editorial enums with expected values', () => {
      expect(Object.values(TenantKind)).toEqual(['agency', 'couple']);
      expect(Object.values(InvitationTier)).toEqual(['lite', 'editorial', 'signature']);
      expect(Object.values(QuizSessionStatus)).toEqual([
        'draft',
        'generated',
        'checkout_started',
        'converted',
        'expired',
      ]);
      expect(Object.values(OrderStatus)).toEqual([
        'pending',
        'paid',
        'failed',
        'expired',
        'refunded',
      ]);
      expect(Object.values(OrderType)).toEqual(['new_purchase', 'upgrade']);
    });

    it('preserves existing live WO enums without modification', () => {
      expect(Object.values(UserRole)).toEqual(['admin', 'client', 'wo', 'scanner']);
      expect(Object.values(PlanType)).toEqual(['basic', 'premium', 'enterprise']);
      expect(Object.values(EventStatus)).toEqual(['draft', 'published', 'completed']);
      expect(Object.values(SectionType)).toEqual([
        'cover',
        'bride_groom',
        'bride',
        'groom',
        'story',
        'verse',
        'countdown',
        'akad_resepsi',
        'rsvp',
        'gallery',
        'video',
        'gift',
        'messages',
        'closing',
        'music',
      ]);
    });

    it('registers all four new models alongside existing models', () => {
      const models = Object.values(Prisma.ModelName);
      expect(models).toContain('QuizSession');
      expect(models).toContain('Order');
      expect(models).toContain('InvitationDesign');
      expect(models).toContain('ScannerAccess');
    });

    it('exposes additive columns on Tenant and EventConfig and hashes scanner PINs', () => {
      expect(Prisma.TenantScalarFieldEnum.kind).toBe('kind');
      expect(Prisma.EventConfigScalarFieldEnum.tier).toBe('tier');
      expect(Prisma.EventConfigScalarFieldEnum.watermark_enabled).toBe('watermark_enabled');
      expect(Prisma.EventConfigScalarFieldEnum.active_until).toBe('active_until');

      expect(Prisma.ScannerAccessScalarFieldEnum.pin_hash).toBe('pin_hash');
      expect('pin' in Prisma.ScannerAccessScalarFieldEnum).toBe(false);
    });
  });

  describe('Additive DDL migration safety', () => {
    it('contains zero destructive statements or edits to existing enums', () => {
      const statements = stripSqlComments(ADDITIVE_SCHEMA_SQL);
      expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|TYPE|INDEX|CONSTRAINT)\b/i);
      expect(statements).not.toMatch(/\bALTER\s+TYPE\b/i);
      expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    });

    it('adds only safe nullable or non-volatile default columns to existing tables', () => {
      expect(ADDITIVE_SCHEMA_SQL).toContain(
        'ALTER TABLE "tenants" ADD COLUMN     "kind" "TenantKind";'
      );
      expect(ADDITIVE_SCHEMA_SQL).toContain('"active_until" TIMESTAMPTZ');
      expect(ADDITIVE_SCHEMA_SQL).toContain('"tier" "InvitationTier"');
      expect(ADDITIVE_SCHEMA_SQL).toContain('"watermark_enabled" BOOLEAN NOT NULL DEFAULT false');
    });

    it('preserves Order as a permanent ledger using ON DELETE SET NULL on all foreign keys', () => {
      const orderFkLines = ADDITIVE_SCHEMA_SQL.split('\n').filter((line) =>
        line.startsWith('ALTER TABLE "orders" ADD CONSTRAINT')
      );
      expect(orderFkLines).toHaveLength(3);
      for (const fkLine of orderFkLines) {
        expect(fkLine).toContain('ON DELETE SET NULL');
        expect(fkLine).not.toContain('ON DELETE CASCADE');
      }
    });

    it('defines required unique constraints and upgrade-ledger composite indexes', () => {
      expect(ADDITIVE_SCHEMA_SQL).toContain('CREATE UNIQUE INDEX "orders_idempotency_key_key"');
      expect(ADDITIVE_SCHEMA_SQL).toContain('CREATE INDEX "orders_event_id_status_idx"');
      expect(ADDITIVE_SCHEMA_SQL).toContain(
        'CREATE UNIQUE INDEX "invitation_designs_event_id_key"'
      );
      expect(ADDITIVE_SCHEMA_SQL).toContain('CREATE UNIQUE INDEX "scanner_accesses_token_key"');
      expect(ADDITIVE_SCHEMA_SQL).toContain('CREATE INDEX "quiz_sessions_status_expires_at_idx"');
    });
  });

  describe('Supabase RLS migration safety', () => {
    const newTables = ['invitation_designs', 'scanner_accesses', 'orders', 'quiz_sessions'];

    it('enables and forces RLS on all four new tables', () => {
      for (const table of newTables) {
        expect(RLS_SQL).toContain(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`);
        expect(RLS_SQL).toContain(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`);
      }
    });

    it('uses InitPlan-wrapped NULLIF current_setting for safe tenant isolation', () => {
      const statements = stripSqlComments(RLS_SQL);
      expect(statements).toContain(
        "(SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)"
      );
      expect(statements).not.toMatch(/\bTO\s+(anon|authenticated|service_role)\b/i);
    });

    it('enforces immutable orders ledger and denies direct non-bypass writes to quiz_sessions', () => {
      expect(RLS_SQL).toContain('CREATE POLICY "orders_deny_delete" ON "orders"');
      expect(RLS_SQL).toContain(
        'CREATE POLICY "quiz_sessions_deny_direct_insert" ON "quiz_sessions"'
      );
      expect(RLS_SQL).toContain(
        'CREATE POLICY "quiz_sessions_deny_direct_update" ON "quiz_sessions"'
      );
      expect(RLS_SQL).toContain(
        'CREATE POLICY "quiz_sessions_deny_direct_delete" ON "quiz_sessions"'
      );
    });
  });
});
