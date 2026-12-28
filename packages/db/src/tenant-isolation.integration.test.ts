import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  TENANT_ISOLATION_FIXTURES,
  TIER_PRICES_IDR,
  assertSafeSeedEnvironment,
  calculateUpgradeDiff,
  cleanupTenantIsolationFixtures,
  seedTenantIsolationFixtures,
  verifyScannerPin,
} from './seeds/tenant-isolation.seed';

const DATABASE_URL = process.env.DATABASE_URL;
const REQUIRE_DB_INTEGRATION = process.env.REQUIRE_DB_INTEGRATION === '1';

if (REQUIRE_DB_INTEGRATION && !DATABASE_URL) {
  throw new Error(
    'REQUIRE_DB_INTEGRATION=1 was set, but DATABASE_URL is missing. Refusing to skip live PostgreSQL RLS integration tests.'
  );
}

const RLS_TEST_ROLE = 'maru_rls_test_role';

type RlsContextMode =
  | { mode: 'tenant'; tenantId: string }
  | { mode: 'empty' }
  | { mode: 'unset' };

interface PgError {
  code?: string;
  message?: string;
}

describe.runIf(Boolean(DATABASE_URL))(
  'MAR-6 PostgreSQL RLS Multi-Tenant Isolation & WO Live Guard (Integration)',
  () => {
    let pool: Pool;
    let prisma: PrismaClient;

    const F = TENANT_ISOLATION_FIXTURES;

    async function withRlsRole<T>(
      context: RlsContextMode,
      fn: (client: PoolClient) => Promise<T>,
      options: { commit?: boolean } = {}
    ): Promise<T> {
      const client = await pool.connect();
      let txActive = false;
      try {
        await client.query('BEGIN');
        txActive = true;
        await client.query(`SET LOCAL ROLE "${RLS_TEST_ROLE}"`);

        if (context.mode === 'tenant') {
          await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [
            context.tenantId,
          ]);
        } else if (context.mode === 'empty') {
          await client.query("SELECT set_config('app.current_tenant_id', $1, true)", ['']);
        }
        // mode === 'unset': intentionally leave app.current_tenant_id unset

        const result = await fn(client);
        await client.query(options.commit ? 'COMMIT' : 'ROLLBACK');
        txActive = false;
        return result;
      } catch (err) {
        if (txActive) {
          await client.query('ROLLBACK').catch(() => undefined);
        }
        throw err;
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      const connectionString = DATABASE_URL!;
      assertSafeSeedEnvironment({
        nodeEnv: process.env.NODE_ENV ?? 'test',
        databaseUrl: connectionString,
      });

      pool = new Pool({ connectionString });
      const adapter = new PrismaPg({ connectionString });
      prisma = new PrismaClient({ adapter });

      // Provision non-superuser, non-bypass RLS test role
      await pool.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${RLS_TEST_ROLE}') THEN
            CREATE ROLE "${RLS_TEST_ROLE}" NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOLOGIN;
          END IF;
        END
        $$;
      `);
      await pool.query(`GRANT USAGE ON SCHEMA public TO "${RLS_TEST_ROLE}"`);
      await pool.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${RLS_TEST_ROLE}"`
      );

      await seedTenantIsolationFixtures(prisma, {
        nodeEnv: process.env.NODE_ENV ?? 'test',
        databaseUrl: connectionString,
      });
    });

    afterAll(async () => {
      if (prisma && DATABASE_URL) {
        await cleanupTenantIsolationFixtures(prisma, {
          nodeEnv: process.env.NODE_ENV ?? 'test',
          databaseUrl: DATABASE_URL,
        });
        await prisma.$disconnect();
      }
      if (pool) {
        await pool.end();
      }
    });

    describe('0. Non-Bypass RLS Enforcement Verification', () => {
      it('executes under a NOSUPERUSER NOBYPASSRLS role with FORCE RLS enabled on all 5 new tables', async () => {
        const roleRow = await withRlsRole({ mode: 'unset' }, async (client) => {
          const { rows } = await client.query<{
            current_user: string;
            rolsuper: boolean;
            rolbypassrls: boolean;
          }>(
            'SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
          );
          return rows[0];
        });

        expect(roleRow.current_user).toBe(RLS_TEST_ROLE);
        expect(roleRow.rolsuper).toBe(false);
        expect(roleRow.rolbypassrls).toBe(false);

        const { rows: tableFlags } = await pool.query<{
          relname: string;
          relrowsecurity: boolean;
          relforcerowsecurity: boolean;
        }>(
          `SELECT relname, relrowsecurity, relforcerowsecurity
           FROM pg_class
           WHERE relname = ANY($1::text[])
           ORDER BY relname`,
          [['invitation_designs', 'orders', 'quiz_sessions', 'scanner_accesses', 'user_password_setup_tokens']]
        );

        expect(tableFlags).toHaveLength(5);
        for (const flag of tableFlags) {
          expect(flag.relrowsecurity).toBe(true);
          expect(flag.relforcerowsecurity).toBe(true);
        }
      });
    });

    it('isolates password setup tokens under a non-bypass role', async () => {
      const tenantId = F.coupleA.tenant.id;
      const user = await prisma.user.create({
        data: {
          tenant_id: tenantId,
          email: randomUUID() + '@example.org',
          name: 'Test',
          role: 'client',
          password_hash: 'discarded',
        },
      });
      try {
        await prisma.userPasswordSetupToken.create({
          data: {
            user_id: user.id,
            tenant_id: tenantId,
            initial_password_hash: user.password_hash,
            token_hash: 'a'.repeat(64),
            expires_at: new Date(),
          },
        });
        const query = (client: PoolClient) =>
          client.query('SELECT token_hash, initial_password_hash FROM user_password_setup_tokens WHERE user_id=$1', [user.id]);
        for (const context of [
          { mode: 'tenant', tenantId },
          { mode: 'tenant', tenantId: F.coupleB.tenant.id },
          { mode: 'empty' },
          { mode: 'unset' },
        ] as const) {
          await withRlsRole(context, async (client) => {
            expect((await query(client)).rowCount).toBe(0);
            expect(
              (
                await client.query(
                  'UPDATE user_password_setup_tokens SET used_at=now() WHERE user_id=$1',
                  [user.id]
                )
              ).rowCount
            ).toBe(0);
            const deleted = await client.query(
              'DELETE FROM user_password_setup_tokens WHERE user_id=$1', [user.id]
            );
            expect(deleted.rowCount).toBe(0);
          });
          await expect(withRlsRole(context, (client) => client.query(
            `INSERT INTO user_password_setup_tokens
              (id, user_id, tenant_id, token_hash, initial_password_hash, expires_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, now(), now())`,
            [randomUUID(), user.id, tenantId, 'b'.repeat(64), user.password_hash]
          ))).rejects.toMatchObject({ code: '42501' });
        }
      } finally {
        await prisma.user.delete({ where: { id: user.id, tenant_id: tenantId } });
      }
    });

    describe('1. Couple A vs Couple B & Agency Isolation', () => {
      it('allows Couple A to read only its own rows and hides all Couple B / WO rows', async () => {
        const result = await withRlsRole(
          { mode: 'tenant', tenantId: F.coupleA.tenant.id },
          async (client) => {
            const designs = await client.query<{ id: string; tenant_id: string }>(
              'SELECT id, tenant_id FROM invitation_designs'
            );
            const scanners = await client.query<{ id: string; tenant_id: string }>(
              'SELECT id, tenant_id FROM scanner_accesses'
            );
            const orders = await client.query<{ id: string; tenant_id: string | null }>(
              'SELECT id, tenant_id FROM orders'
            );
            const quizzes = await client.query<{ id: string; tenant_id: string | null }>(
              'SELECT id, tenant_id FROM quiz_sessions'
            );
            return {
              designs: designs.rows,
              scanners: scanners.rows,
              orders: orders.rows,
              quizzes: quizzes.rows,
            };
          }
        );

        expect(result.designs.map((r) => r.id)).toEqual([F.coupleA.invitationDesign.id]);
        expect(result.scanners.map((r) => r.id)).toEqual([F.coupleA.scannerAccess.id]);
        expect(result.orders).toHaveLength(4);
        expect(result.orders.every((r) => r.tenant_id === F.coupleA.tenant.id)).toBe(true);
        expect(result.quizzes.map((r) => r.id)).toEqual([F.coupleA.convertedQuizSession.id]);
      });

      it('allows Couple A to update its own InvitationDesign, ScannerAccess, and Order, and insert its own Order', async () => {
        const tempOrderId = randomUUID();
        const tempIdempotencyKey = `mar6-rls-own-insert-${tempOrderId}`;

        try {
          await withRlsRole(
            { mode: 'tenant', tenantId: F.coupleA.tenant.id },
            async (client) => {
              const designUpdate = await client.query(
                'UPDATE invitation_designs SET art_direction = $1 WHERE id = $2',
                ['editorial_magazine', F.coupleA.invitationDesign.id]
              );
              expect(designUpdate.rowCount).toBe(1);

              const scannerUpdate = await client.query(
                'UPDATE scanner_accesses SET is_simulation_enabled = $1 WHERE id = $2',
                [true, F.coupleA.scannerAccess.id]
              );
              expect(scannerUpdate.rowCount).toBe(1);

              const orderUpdate = await client.query(
                'UPDATE orders SET payment_method = $1 WHERE id = $2',
                ['qris', F.coupleA.orders.paidLite.id]
              );
              expect(orderUpdate.rowCount).toBe(1);

              const orderInsert = await client.query(
                `INSERT INTO orders (id, idempotency_key, status, order_type, tier, amount_due, currency, market_code, locale, payment_gateway, tenant_id, event_id, updated_at)
                 VALUES ($1, $2, 'pending', 'upgrade', 'signature', 120000, 'IDR', 'ID', 'id', 'doku', $3, $4, NOW())`,
                [tempOrderId, tempIdempotencyKey, F.coupleA.tenant.id, F.coupleA.event.id]
              );
              expect(orderInsert.rowCount).toBe(1);
            },
            { commit: true }
          );

          const inserted = await prisma.order.findUnique({ where: { id: tempOrderId } });
          expect(inserted?.tenant_id).toBe(F.coupleA.tenant.id);
        } finally {
          await prisma.order.deleteMany({ where: { id: tempOrderId } });
        }
      });

      it('blocks Couple A from updating or deleting Couple B or Agency WO rows (0 rows affected, data intact)', async () => {
        await withRlsRole(
          { mode: 'tenant', tenantId: F.coupleA.tenant.id },
          async (client) => {
            const updDesign = await client.query(
              'UPDATE invitation_designs SET art_direction = $1 WHERE id = $2',
              ['cinema', F.coupleB.invitationDesign.id]
            );
            expect(updDesign.rowCount).toBe(0);

            const delDesign = await client.query(
              'DELETE FROM invitation_designs WHERE id = $1',
              [F.coupleB.invitationDesign.id]
            );
            expect(delDesign.rowCount).toBe(0);

            const updScanner = await client.query(
              'UPDATE scanner_accesses SET is_simulation_enabled = true WHERE id = $1',
              [F.coupleB.scannerAccess.id]
            );
            expect(updScanner.rowCount).toBe(0);

            const delScanner = await client.query(
              'DELETE FROM scanner_accesses WHERE id = $1',
              [F.coupleB.scannerAccess.id]
            );
            expect(delScanner.rowCount).toBe(0);

            const updOrder = await client.query(
              "UPDATE orders SET status = 'refunded' WHERE id = $1",
              [F.coupleB.order.id]
            );
            expect(updOrder.rowCount).toBe(0);

            const delOrder = await client.query('DELETE FROM orders WHERE id = $1', [
              F.coupleB.order.id,
            ]);
            expect(delOrder.rowCount).toBe(0);

            // Agency WO rows are equally untouchable by Couple A
            const updAgencyEvent = await client.query(
              'UPDATE events SET venue_name = $1 WHERE id = $2',
              ['Tampered Venue', F.agencyWo.event.id]
            );
            expect(updAgencyEvent.rowCount).toBe(0);

            const delAgencyConfig = await client.query('DELETE FROM event_configs WHERE id = $1', [
              F.agencyWo.eventConfig.id,
            ]);
            expect(delAgencyConfig.rowCount).toBe(0);
          },
          { commit: true }
        );

        // Verify Couple B and Agency WO records remain completely untouched
        const coupleBDesign = await prisma.invitationDesign.findUnique({
          where: { id: F.coupleB.invitationDesign.id },
        });
        const coupleBScanner = await prisma.scannerAccess.findUnique({
          where: { id: F.coupleB.scannerAccess.id },
        });
        const coupleBOrder = await prisma.order.findUnique({
          where: { id: F.coupleB.order.id },
        });
        const agencyConfig = await prisma.eventConfig.findUnique({
          where: { id: F.agencyWo.eventConfig.id },
        });

        expect(coupleBDesign?.art_direction).toBe(F.coupleB.invitationDesign.art_direction);
        expect(coupleBScanner?.is_simulation_enabled).toBe(false);
        expect(coupleBOrder?.status).toBe('paid');
        expect(agencyConfig?.watermark_enabled).toBe(false);
        expect(agencyConfig?.tier).toBeNull();
      });

      it('symmetrically isolates Couple B to only its own rows across all 4 editorial tables', async () => {
        const result = await withRlsRole(
          { mode: 'tenant', tenantId: F.coupleB.tenant.id },
          async (client) => {
            const designs = await client.query<{ id: string }>('SELECT id FROM invitation_designs');
            const scanners = await client.query<{ id: string }>('SELECT id FROM scanner_accesses');
            const orders = await client.query<{ id: string }>('SELECT id FROM orders');
            const quizzes = await client.query<{ id: string }>('SELECT id FROM quiz_sessions');
            return {
              designs: designs.rows.map((r) => r.id),
              scanners: scanners.rows.map((r) => r.id),
              orders: orders.rows.map((r) => r.id),
              quizzes: quizzes.rows.map((r) => r.id),
            };
          }
        );

        expect(result.designs).toEqual([F.coupleB.invitationDesign.id]);
        expect(result.scanners).toEqual([F.coupleB.scannerAccess.id]);
        expect(result.orders).toEqual([F.coupleB.order.id]);
        expect(result.quizzes).toEqual([F.coupleB.convertedQuizSession.id]);
      });

      it('rejects Couple A inserting rows with Couple B tenant_id (42501 RLS WITH CHECK violation)', async () => {
        const fakeEventId = F.coupleB.event.id;
        const fakeTenantId = F.coupleB.tenant.id;

        const expectRlsDenied = async (queryFn: (client: PoolClient) => Promise<unknown>) => {
          let caught: PgError | undefined;
          try {
            await withRlsRole({ mode: 'tenant', tenantId: F.coupleA.tenant.id }, queryFn);
          } catch (err) {
            caught = err as PgError;
          }
          expect(caught).toBeDefined();
          expect(caught?.code).toBe('42501');
        };

        await expectRlsDenied((client) =>
          client.query(
            `INSERT INTO invitation_designs (id, tenant_id, event_id, schema_version, art_direction, tokens, updated_at)
             VALUES ($1, $2, $3, '1.0.0', 'cinema', '{}'::jsonb, NOW())`,
            [randomUUID(), fakeTenantId, fakeEventId]
          )
        );

        await expectRlsDenied((client) =>
          client.query(
            `INSERT INTO scanner_accesses (id, tenant_id, event_id, token, pin_hash, valid_from, valid_until, updated_at)
             VALUES ($1, $2, $3, $4, $5, NOW(), NOW() + interval '1 day', NOW())`,
            [
              randomUUID(),
              fakeTenantId,
              fakeEventId,
              `cross-${randomUUID().slice(0, 8)}`,
              F.coupleA.scannerAccess.pin_hash,
            ]
          )
        );

        await expectRlsDenied((client) =>
          client.query(
            `INSERT INTO orders (id, idempotency_key, status, order_type, tier, amount_due, currency, market_code, locale, payment_gateway, tenant_id, event_id, updated_at)
             VALUES ($1, $2, 'pending', 'new_purchase', 'lite', 99000, 'IDR', 'ID', 'id', 'doku', $3, $4, NOW())`,
            [randomUUID(), `cross-order-${randomUUID()}`, fakeTenantId, fakeEventId]
          )
        );
      });
    });

    describe('2. Legacy WO (kind=null) & Agency (kind=agency) Live Guard', () => {
      it('preserves pre-migration WO defaults and isolates WO tenants from all Couple editorial tables', async () => {
        const woFixtures = [
          { label: 'legacy WO (kind=null)', fixture: F.legacyWo, expectedKind: null },
          { label: 'agency WO (kind=agency)', fixture: F.agencyWo, expectedKind: 'agency' },
        ];

        for (const { fixture, expectedKind } of woFixtures) {
          const snapshot = await withRlsRole(
            { mode: 'tenant', tenantId: fixture.tenant.id },
            async (client) => {
              const tenant = await client.query<{ id: string; kind: string | null }>(
                'SELECT id, kind FROM tenants WHERE id = $1',
                [fixture.tenant.id]
              );
              const events = await client.query<{ id: string; tenant_id: string }>(
                'SELECT id, tenant_id FROM events'
              );
              const configs = await client.query<{
                event_id: string;
                watermark_enabled: boolean;
                tier: string | null;
                active_until: Date | null;
              }>('SELECT event_id, watermark_enabled, tier, active_until FROM event_configs');

              const designs = await client.query('SELECT id FROM invitation_designs');
              const scanners = await client.query('SELECT id FROM scanner_accesses');
              const orders = await client.query('SELECT id FROM orders');
              const quizzes = await client.query('SELECT id FROM quiz_sessions');

              return {
                tenant: tenant.rows[0],
                events: events.rows,
                configs: configs.rows,
                editorialCounts: {
                  designs: designs.rowCount ?? 0,
                  scanners: scanners.rowCount ?? 0,
                  orders: orders.rowCount ?? 0,
                  quizzes: quizzes.rowCount ?? 0,
                },
              };
            }
          );

          expect(snapshot.tenant.kind).toBe(expectedKind);
          expect(snapshot.events.map((e) => e.id)).toEqual([fixture.event.id]);
          expect(snapshot.configs).toHaveLength(1);
          expect(snapshot.configs[0]).toEqual({
            event_id: fixture.event.id,
            watermark_enabled: false,
            tier: null,
            active_until: null,
          });
          expect(snapshot.editorialCounts).toEqual({
            designs: 0,
            scanners: 0,
            orders: 0,
            quizzes: 0,
          });
        }
      });
    });

    describe('3. Unset / Empty app.current_tenant_id Safety', () => {
      it('returns 0 rows cleanly on all 4 new tables without 22P02 when tenant setting is unset or empty', async () => {
        const modes: RlsContextMode[] = [{ mode: 'unset' }, { mode: 'empty' }];

        for (const context of modes) {
          const counts = await withRlsRole(context, async (client) => {
            const designs = await client.query('SELECT id FROM invitation_designs');
            const scanners = await client.query('SELECT id FROM scanner_accesses');
            const orders = await client.query('SELECT id FROM orders');
            const quizzes = await client.query('SELECT id FROM quiz_sessions');
            return {
              designs: designs.rowCount ?? 0,
              scanners: scanners.rowCount ?? 0,
              orders: orders.rowCount ?? 0,
              quizzes: quizzes.rowCount ?? 0,
            };
          });

          expect(counts).toEqual({ designs: 0, scanners: 0, orders: 0, quizzes: 0 });
        }
      });
    });

    describe('4. Order Ledger Immutability & Pre-Provisioning Protection', () => {
      it('blocks DELETE on orders even for Couple A own order (orders_deny_delete)', async () => {
        const deletedCount = await withRlsRole(
          { mode: 'tenant', tenantId: F.coupleA.tenant.id },
          async (client) => {
            const res = await client.query('DELETE FROM orders WHERE id = $1', [
              F.coupleA.orders.paidLite.id,
            ]);
            return res.rowCount ?? 0;
          },
          { commit: true }
        );

        expect(deletedCount).toBe(0);
        const stillExists = await prisma.order.findUnique({
          where: { id: F.coupleA.orders.paidLite.id },
        });
        expect(stillExists).not.toBeNull();
      });

      it('hides pre-provisioning orders (tenant_id IS NULL) from every tenant and unset contexts', async () => {
        const contexts: RlsContextMode[] = [
          { mode: 'tenant', tenantId: F.coupleA.tenant.id },
          { mode: 'tenant', tenantId: F.coupleB.tenant.id },
          { mode: 'tenant', tenantId: F.agencyWo.tenant.id },
          { mode: 'tenant', tenantId: F.legacyWo.tenant.id },
          { mode: 'unset' },
          { mode: 'empty' },
        ];

        for (const context of contexts) {
          const leaked = await withRlsRole(context, async (client) => {
            const byId = await client.query('SELECT id FROM orders WHERE id = $1', [
              F.prePayOrder.id,
            ]);
            const nullTenant = await client.query('SELECT id FROM orders WHERE tenant_id IS NULL');
            return (byId.rowCount ?? 0) + (nullTenant.rowCount ?? 0);
          });

          expect(leaked).toBe(0);
        }
      });

      it('preserves Order rows with NULL foreign keys when parent Event or QuizSession is deleted (ON DELETE SET NULL)', async () => {
        const disposableEventId = randomUUID();
        const disposableQuizId = randomUUID();
        const disposableOrderId = randomUUID();

        try {
          await prisma.event.create({
            data: {
              id: disposableEventId,
              tenant_id: F.coupleA.tenant.id,
              slug: `mar6-disposable-event-${disposableEventId.slice(0, 8)}`,
              bride_name: 'Disposable Bride',
              groom_name: 'Disposable Groom',
              event_date: new Date('2027-08-01T00:00:00.000Z'),
              venue_name: 'Test Venue',
              venue_address: 'Jakarta',
              venue_maps_url: 'https://maps.google.com/?q=Jakarta',
              akad_start: '08:00',
              akad_end: '10:00',
              resepsi_start: '11:00',
              resepsi_end: '14:00',
              status: 'draft',
            },
          });

          await prisma.quizSession.create({
            data: {
              id: disposableQuizId,
              status: 'converted',
              tenant_id: F.coupleA.tenant.id,
              event_id: disposableEventId,
              expires_at: new Date('2027-08-15T00:00:00.000Z'),
            },
          });

          await prisma.order.create({
            data: {
              id: disposableOrderId,
              idempotency_key: `mar6-disposable-order-${disposableOrderId}`,
              status: 'paid',
              order_type: 'new_purchase',
              tier: 'lite',
              amount_due: 99_000,
              currency: 'IDR',
              market_code: 'ID',
              locale: 'id',
              payment_gateway: 'doku',
              tenant_id: F.coupleA.tenant.id,
              event_id: disposableEventId,
              quiz_session_id: disposableQuizId,
              paid_at: new Date(),
            },
          });

          // Delete both parent Event and QuizSession (owner/service context)
          await prisma.event.delete({ where: { id: disposableEventId } });
          await prisma.quizSession.delete({ where: { id: disposableQuizId } });

          const survivingOrder = await prisma.order.findUnique({
            where: { id: disposableOrderId },
          });
          expect(survivingOrder).not.toBeNull();
          expect(survivingOrder?.event_id).toBeNull();
          expect(survivingOrder?.quiz_session_id).toBeNull();
          expect(survivingOrder?.amount_due).toBe(99_000);
        } finally {
          await prisma.order.deleteMany({ where: { id: disposableOrderId } });
          await prisma.quizSession.deleteMany({ where: { id: disposableQuizId } });
          await prisma.event.deleteMany({ where: { id: disposableEventId } });
        }
      });
    });

    describe('5. QuizSession RLS Protection', () => {
      it('denies direct INSERT, UPDATE, and DELETE on quiz_sessions and isolates SELECT to owning tenant', async () => {
        // Direct INSERT rejected with 42501
        let insertError: PgError | undefined;
        try {
          await withRlsRole(
            { mode: 'tenant', tenantId: F.coupleA.tenant.id },
            async (client) => {
              await client.query(
                `INSERT INTO quiz_sessions (id, status, tenant_id, expires_at, updated_at)
                 VALUES ($1, 'draft', $2, NOW() + interval '14 days', NOW())`,
                [randomUUID(), F.coupleA.tenant.id]
              );
            }
          );
        } catch (err) {
          insertError = err as PgError;
        }
        expect(insertError?.code).toBe('42501');

        // Direct UPDATE & DELETE affect 0 rows even on Couple A's own converted session
        const mutationCounts = await withRlsRole(
          { mode: 'tenant', tenantId: F.coupleA.tenant.id },
          async (client) => {
            const upd = await client.query(
              'UPDATE quiz_sessions SET tagline = $1 WHERE id = $2',
              ['tampered', F.coupleA.convertedQuizSession.id]
            );
            const del = await client.query('DELETE FROM quiz_sessions WHERE id = $1', [
              F.coupleA.convertedQuizSession.id,
            ]);
            const visible = await client.query<{ id: string }>(
              'SELECT id FROM quiz_sessions ORDER BY id'
            );
            return {
              updated: upd.rowCount ?? 0,
              deleted: del.rowCount ?? 0,
              visibleIds: visible.rows.map((r) => r.id),
            };
          },
          { commit: true }
        );

        expect(mutationCounts.updated).toBe(0);
        expect(mutationCounts.deleted).toBe(0);
        // Only Couple A's converted session is visible (never Couple B's or pre-pay orphan)
        expect(mutationCounts.visibleIds).toEqual([F.coupleA.convertedQuizSession.id]);
        expect(mutationCounts.visibleIds).not.toContain(F.prePayQuizSession.id);
        expect(mutationCounts.visibleIds).not.toContain(F.coupleB.convertedQuizSession.id);
      });
    });

    describe('6. Server-Side Upgrade Diff Calculation (SUM(amount_due) WHERE status = paid)', () => {
      it('sums only paid orders on Couple A event and calculates exact Signature upgrade diff', async () => {
        // Prisma aggregate verification
        const aggregate = await prisma.order.aggregate({
          where: {
            tenant_id: F.coupleA.tenant.id,
            event_id: F.coupleA.event.id,
            status: 'paid',
          },
          _sum: { amount_due: true },
        });
        const prismaPaidTotal = aggregate._sum.amount_due ?? 0;
        expect(prismaPaidTotal).toBe(229_000);

        // Parameterized SQL aggregate under Couple A's non-bypass RLS context
        const rlsPaidTotal = await withRlsRole(
          { mode: 'tenant', tenantId: F.coupleA.tenant.id },
          async (client) => {
            const { rows } = await client.query<{ paid_total: number }>(
              `SELECT COALESCE(SUM(amount_due), 0)::int AS paid_total
               FROM orders
               WHERE event_id = $1 AND status = 'paid'`,
              [F.coupleA.event.id]
            );
            return rows[0].paid_total;
          }
        );

        expect(rlsPaidTotal).toBe(229_000);
        expect(calculateUpgradeDiff(TIER_PRICES_IDR.signature, rlsPaidTotal)).toBe(120_000);
        expect(calculateUpgradeDiff(TIER_PRICES_IDR.editorial, rlsPaidTotal)).toBe(0);
        expect(calculateUpgradeDiff(TIER_PRICES_IDR.lite, rlsPaidTotal)).toBe(0);
      });
    });

    describe('7. Seed Idempotency & Security Assertions (Live DB)', () => {
      it('re-runs seed twice consecutively with identical row counts and no duplicate-key errors', async () => {
        const snapshotCounts = async () => ({
          tenants: await prisma.tenant.count({ where: { id: { in: [...F.allIds.tenants] } } }),
          events: await prisma.event.count({ where: { id: { in: [...F.allIds.events] } } }),
          eventConfigs: await prisma.eventConfig.count({
            where: { id: { in: [...F.allIds.eventConfigs] } },
          }),
          quizSessions: await prisma.quizSession.count({
            where: { id: { in: [...F.allIds.quizSessions] } },
          }),
          orders: await prisma.order.count({ where: { id: { in: [...F.allIds.orders] } } }),
          invitationDesigns: await prisma.invitationDesign.count({
            where: { id: { in: [...F.allIds.invitationDesigns] } },
          }),
          scannerAccesses: await prisma.scannerAccess.count({
            where: { id: { in: [...F.allIds.scannerAccesses] } },
          }),
        });

        await seedTenantIsolationFixtures(prisma, {
          nodeEnv: 'test',
          databaseUrl: DATABASE_URL,
        });
        const afterFirst = await snapshotCounts();

        await seedTenantIsolationFixtures(prisma, {
          nodeEnv: 'test',
          databaseUrl: DATABASE_URL,
        });
        const afterSecond = await snapshotCounts();

        expect(afterFirst).toEqual(afterSecond);
        expect(afterSecond).toEqual({
          tenants: 4,
          events: 4,
          eventConfigs: 4,
          quizSessions: 3,
          orders: 6,
          invitationDesigns: 2,
          scannerAccesses: 2,
        });
      });

      it('stores hashed scrypt PINs (never plaintext) and valid DesignTokensV1 snake_case JSON in DB', async () => {
        const scannerA = await prisma.scannerAccess.findUniqueOrThrow({
          where: { id: F.coupleA.scannerAccess.id },
        });
        const scannerB = await prisma.scannerAccess.findUniqueOrThrow({
          where: { id: F.coupleB.scannerAccess.id },
        });

        for (const [record, rawPin] of [
          [scannerA, F.coupleA.scannerAccess.rawPinForTestVerification],
          [scannerB, F.coupleB.scannerAccess.rawPinForTestVerification],
        ] as const) {
          expect(record.pin_hash).not.toBe(rawPin);
          expect(record.pin_hash).not.toContain(rawPin);
          expect(record.pin_hash).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
          expect(verifyScannerPin(rawPin, record.pin_hash)).toBe(true);
          expect(verifyScannerPin('999999', record.pin_hash)).toBe(false);
        }

        const designA = await prisma.invitationDesign.findUniqueOrThrow({
          where: { id: F.coupleA.invitationDesign.id },
        });
        const tokens = designA.tokens as Record<string, unknown>;
        expect(tokens.schema_version).toBe('1.0.0');
        expect(tokens.motion).toEqual({
          duration_ms: 320,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          intensity: 'subtle',
          reduced_motion_fallback: 'fade',
        });
      });

      it('rejects NODE_ENV=production when invoking seed against live client', async () => {
        await expect(
          seedTenantIsolationFixtures(prisma, {
            nodeEnv: 'production',
            databaseUrl: DATABASE_URL,
          })
        ).rejects.toThrow(/production/i);
      });
    });
  }
);
