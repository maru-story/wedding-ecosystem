import { describe, it, expect, vi } from 'vitest';
import {
  TENANT_ISOLATION_FIXTURES,
  TIER_PRICES_IDR,
  assertSafeSeedEnvironment,
  hashScannerPin,
  verifyScannerPin,
  calculateUpgradeDiff,
  seedTenantIsolationFixtures,
  cleanupTenantIsolationFixtures,
  type SeedPrismaClient,
} from './tenant-isolation.seed';

function createMockPrismaClient(): SeedPrismaClient {
  return {
    tenant: { upsert: vi.fn().mockResolvedValue({}), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    event: { upsert: vi.fn().mockResolvedValue({}), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    eventConfig: { upsert: vi.fn().mockResolvedValue({}), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    quizSession: { upsert: vi.fn().mockResolvedValue({}), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    order: { upsert: vi.fn().mockResolvedValue({}), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    invitationDesign: { upsert: vi.fn().mockResolvedValue({}), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    scannerAccess: { upsert: vi.fn().mockResolvedValue({}), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
  };
}

describe('MAR-6 Deterministic Tenant Isolation Seed (Unit)', () => {
  describe('Production Safety Guard', () => {
    it('always refuses to run when NODE_ENV is production, even with test override', () => {
      expect(() =>
        assertSafeSeedEnvironment({
          nodeEnv: 'production',
          databaseUrl: 'postgresql://postgres:postgres@localhost:5432/wedding_rls_test',
          allowNonLocalTestDb: true,
        })
      ).toThrow(/production/i);
    });

    it('rejects missing or invalid database URLs', () => {
      expect(() =>
        assertSafeSeedEnvironment({ nodeEnv: 'test', databaseUrl: '' })
      ).toThrow(/DATABASE_URL/i);

      expect(() =>
        assertSafeSeedEnvironment({ nodeEnv: 'test', databaseUrl: 'not-a-valid-url' })
      ).toThrow(/valid PostgreSQL URL/i);

      expect(() =>
        assertSafeSeedEnvironment({ nodeEnv: 'test', databaseUrl: 'https://localhost:5432/test' })
      ).toThrow(/PostgreSQL/i);
    });

    it('rejects non-local hosts by default and never leaks credentials in error messages', () => {
      const remoteUrl = 'postgresql://admin:s3cr3tPassw0rd@db.example.internal:5432/wedding_test';
      let caughtMessage = '';
      try {
        assertSafeSeedEnvironment({ nodeEnv: 'test', databaseUrl: remoteUrl });
      } catch (err) {
        caughtMessage = (err as Error).message;
      }

      expect(caughtMessage).toMatch(/local/i);
      expect(caughtMessage).not.toContain('s3cr3tPassw0rd');
    });

    it('always rejects managed production cloud hosts even with allowNonLocalTestDb', () => {
      expect(() =>
        assertSafeSeedEnvironment({
          nodeEnv: 'test',
          databaseUrl: 'postgresql://postgres:secret@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres',
          allowNonLocalTestDb: true,
        })
      ).toThrow(/managed cloud|production/i);
    });

    it('rejects non-test local database names unless explicitly overridden', () => {
      expect(() =>
        assertSafeSeedEnvironment({
          nodeEnv: 'test',
          databaseUrl: 'postgresql://postgres:postgres@localhost:5432/production_billing',
        })
      ).toThrow(/test|local|dev/i);
    });

    it('allows safe local test/dev databases and non-cloud test harness override', () => {
      expect(() =>
        assertSafeSeedEnvironment({
          nodeEnv: 'test',
          databaseUrl: 'postgresql://postgres:postgres@localhost:5432/wedding_rls_integration_test',
        })
      ).not.toThrow();

      expect(() =>
        assertSafeSeedEnvironment({
          nodeEnv: 'development',
          databaseUrl: 'postgresql://postgres:postgres@127.0.0.1:5432/wedding_digital_saas_test',
        })
      ).not.toThrow();

      expect(() =>
        assertSafeSeedEnvironment({
          nodeEnv: 'test',
          databaseUrl: 'postgresql://postgres:postgres@pg-ci-service:5432/ci_sandbox',
          allowNonLocalTestDb: true,
        })
      ).not.toThrow();
    });
  });

  describe('Scanner PIN Hashing (crypto.scryptSync)', () => {
    it('hashes a 6-digit PIN into a non-plaintext scrypt format and verifies it', () => {
      const rawPin = '482913';
      const hashed = hashScannerPin(rawPin);

      expect(hashed).not.toBe(rawPin);
      expect(hashed).not.toContain(rawPin);
      expect(hashed).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
      expect(verifyScannerPin(rawPin, hashed)).toBe(true);
      expect(verifyScannerPin('000000', hashed)).toBe(false);
    });

    it('rejects non-6-digit PINs and malformed hashes', () => {
      expect(() => hashScannerPin('12345')).toThrow(/6-digit/i);
      expect(() => hashScannerPin('12345a')).toThrow(/6-digit/i);
      expect(verifyScannerPin('482913', 'plaintext-hash')).toBe(false);
      expect(verifyScannerPin('482913', 'scrypt$bad$short')).toBe(false);
    });
  });

  describe('Deterministic Fixture Contract', () => {
    it('defines legacy WO (kind=null), agency WO (kind=agency), and two isolated couple tenants', () => {
      expect(TENANT_ISOLATION_FIXTURES.legacyWo.tenant.kind).toBeNull();
      expect(TENANT_ISOLATION_FIXTURES.agencyWo.tenant.kind).toBe('agency');
      expect(TENANT_ISOLATION_FIXTURES.coupleA.tenant.kind).toBe('couple');
      expect(TENANT_ISOLATION_FIXTURES.coupleB.tenant.kind).toBe('couple');

      // WO Live Guard defaults
      for (const wo of [TENANT_ISOLATION_FIXTURES.legacyWo, TENANT_ISOLATION_FIXTURES.agencyWo]) {
        expect(wo.eventConfig.watermark_enabled).toBe(false);
        expect(wo.eventConfig.tier).toBeNull();
        expect(wo.eventConfig.active_until).toBeNull();
      }
    });

    it('embeds valid DesignTokensV1 snake_case including motion tokens in quiz sessions and designs', () => {
      const tokens = TENANT_ISOLATION_FIXTURES.coupleA.designTokens;
      expect(tokens.schema_version).toBe('1.0.0');
      expect(tokens.art_direction).toBe('editorial_magazine');
      expect(tokens.motion).toEqual(
        expect.objectContaining({
          duration_ms: expect.any(Number),
          easing: expect.any(String),
          intensity: expect.stringMatching(/^(subtle|moderate|expressive)$/),
          reduced_motion_fallback: expect.stringMatching(/^(instant|fade)$/),
        })
      );
      expect(tokens.palette.contrast.wcag_level).toMatch(/^(AA|AAA)$/);
      expect(tokens.sections_order.length).toBeGreaterThan(0);
    });

    it('hashes scanner access PINs and sets H-7 to H+1 validity window', () => {
      const coupleAScanner = TENANT_ISOLATION_FIXTURES.coupleA.scannerAccess;
      expect(coupleAScanner.pin_hash).not.toBe(coupleAScanner.rawPinForTestVerification);
      expect(coupleAScanner.pin_hash).toMatch(/^scrypt\$[0-9a-f]+\$[0-9a-f]{64}$/);
      expect(
        verifyScannerPin(coupleAScanner.rawPinForTestVerification, coupleAScanner.pin_hash)
      ).toBe(true);
      expect(coupleAScanner.is_simulation_enabled).toBe(true);

      const eventDateMs = TENANT_ISOLATION_FIXTURES.coupleA.event.event_date.getTime();
      const dayMs = 24 * 60 * 60 * 1000;
      expect(eventDateMs - coupleAScanner.valid_from.getTime()).toBe(7 * dayMs);
      expect(coupleAScanner.valid_until.getTime() - eventDateMs).toBe(1 * dayMs);
    });
  });

  describe('Server-Side Upgrade Diff Calculation', () => {
    it('calculates exact upgrade difference from paid ledger total and clamps at 0', () => {
      expect(TIER_PRICES_IDR).toEqual({ lite: 99_000, editorial: 229_000, signature: 349_000 });
      expect(calculateUpgradeDiff(TIER_PRICES_IDR.editorial, 99_000)).toBe(130_000);
      expect(calculateUpgradeDiff(TIER_PRICES_IDR.signature, 99_000 + 130_000)).toBe(120_000);
      expect(calculateUpgradeDiff(TIER_PRICES_IDR.editorial, 229_000)).toBe(0);
      expect(calculateUpgradeDiff(TIER_PRICES_IDR.lite, 229_000)).toBe(0);
    });

    it('rejects negative or non-integer amounts', () => {
      expect(() => calculateUpgradeDiff(-1, 0)).toThrow();
      expect(() => calculateUpgradeDiff(349_000, -100)).toThrow();
      expect(() => calculateUpgradeDiff(349_000.5, 0)).toThrow();
    });
  });

  describe('Seed & Cleanup Execution Contract (Mocked Prisma)', () => {
    const safeOptions = {
      nodeEnv: 'test',
      databaseUrl: 'postgresql://postgres:postgres@localhost:5432/wedding_rls_integration_test',
    };

    it('refuses to call Prisma when production guard fails', async () => {
      const mockPrisma = createMockPrismaClient();
      await expect(
        seedTenantIsolationFixtures(mockPrisma, {
          nodeEnv: 'production',
          databaseUrl: safeOptions.databaseUrl,
        })
      ).rejects.toThrow(/production/i);

      expect(mockPrisma.tenant.upsert).not.toHaveBeenCalled();
    });

    it('upserts all deterministic fixtures idempotently without unscoped deletes', async () => {
      const mockPrisma = createMockPrismaClient();

      const first = await seedTenantIsolationFixtures(mockPrisma, safeOptions);
      const second = await seedTenantIsolationFixtures(mockPrisma, safeOptions);

      expect(first).toEqual(second);
      expect(first.counts).toEqual({
        tenants: 4,
        events: 4,
        eventConfigs: 4,
        quizSessions: 3,
        orders: 6,
        invitationDesigns: 2,
        scannerAccesses: 2,
      });

      // Upsert called twice per deterministic fixture (once per seed run)
      expect(mockPrisma.tenant.upsert).toHaveBeenCalledTimes(8);
      expect(mockPrisma.event.upsert).toHaveBeenCalledTimes(8);
      expect(mockPrisma.eventConfig.upsert).toHaveBeenCalledTimes(8);
      expect(mockPrisma.quizSession.upsert).toHaveBeenCalledTimes(6);
      expect(mockPrisma.order.upsert).toHaveBeenCalledTimes(12);
      expect(mockPrisma.invitationDesign.upsert).toHaveBeenCalledTimes(4);
      expect(mockPrisma.scannerAccess.upsert).toHaveBeenCalledTimes(4);

      // Seed never performs unscoped deletes
      expect(mockPrisma.tenant.deleteMany).not.toHaveBeenCalled();
      expect(mockPrisma.order.deleteMany).not.toHaveBeenCalled();
    });

    it('scopes cleanup strictly to deterministic fixture IDs', async () => {
      const mockPrisma = createMockPrismaClient();

      await cleanupTenantIsolationFixtures(mockPrisma, safeOptions);

      for (const delegate of [
        mockPrisma.order,
        mockPrisma.scannerAccess,
        mockPrisma.invitationDesign,
        mockPrisma.quizSession,
        mockPrisma.eventConfig,
        mockPrisma.event,
        mockPrisma.tenant,
      ]) {
        expect(delegate.deleteMany).toHaveBeenCalledTimes(1);
        const arg = vi.mocked(delegate.deleteMany).mock.calls[0]?.[0];
        const idFilter = arg?.where?.id;
        expect(typeof idFilter).toBe('object');
        const scopedIds =
          typeof idFilter === 'object' && idFilter !== null && 'in' in idFilter ? idFilter.in : [];
        expect(Array.isArray(scopedIds)).toBe(true);
        expect(Array.isArray(scopedIds) ? scopedIds.length : 0).toBeGreaterThan(0);
      }
    });
  });
});
