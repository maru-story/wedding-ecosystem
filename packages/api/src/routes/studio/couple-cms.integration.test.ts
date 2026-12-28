import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import type { PrismaClient, TenantKind } from '@wedding/db';

const skipLive = !process.env.DATABASE_URL || process.env.REQUIRE_DB_INTEGRATION !== '1';

describe.skipIf(skipLive)('MAR-18 Couple CMS Guard, 2-Phase Reorder & Design Anti-Tamper', () => {
  let db: PrismaClient;
  let app: FastifyInstance;
  let jwtSecret: string;
  let baseTokens: Record<string, unknown>;
  const sessions: string[] = [];
  const tenants: string[] = [];
  const password = 'Password123!';

  beforeAll(async () => {
    const mod = await import('@wedding/db');
    db = mod.prisma;
    baseTokens = mod.TENANT_ISOLATION_FIXTURES.coupleA.designTokens as Record<string, unknown>;
    mod.assertSafeSeedEnvironment({
      databaseUrl: process.env.DATABASE_URL!,
      nodeEnv: process.env.NODE_ENV!,
    });
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PAYMENT_ADAPTER', 'dev_mock');

    const { auth } = await import('../../plugins/auth');
    const { authRoutes } = await import('../auth');
    const { studioRoutes } = await import('./studio');
    const { eventRoutes } = await import('../events');
    const { cmsRoutes } = await import('../cms');
    const { scannerRoutes } = await import('../scanner');
    const { checkinRoutes } = await import('../checkin');
    const { adminRoutes } = await import('../admin');
    const { invitationRoutes } = await import('../invitations');

    jwtSecret = randomUUID();
    app = Fastify();
    app.register(auth, { jwtSecret, prisma: db });
    app.register(authRoutes, {
      prefix: '/auth',
      prisma: db,
      jwtSecret,
      refreshSecret: randomUUID(),
    });
    app.register(studioRoutes, { db, secret: jwtSecret });
    app.register(eventRoutes, { prefix: '/events', prisma: db });
    app.register(cmsRoutes, { prefix: '/cms', prisma: db });
    app.register(scannerRoutes, { prefix: '/scanner', prisma: db });
    app.register(checkinRoutes, { prefix: '/checkin', prisma: db });
    app.register(async (instance) => {
      instance.get('/future', { onRequest: instance.authenticate }, async () => ({ ok: true }));
    });
    app.register(adminRoutes, { prefix: '/admin', prisma: db });
    app.register(invitationRoutes, { prefix: '/invitations', prisma: db });
    await app.ready();
  });

  afterAll(async () => {
    const where = { quiz_session_id: { in: sessions } };
    const paid = (await db.order.findMany({ where })).flatMap((o) =>
      o.tenant_id ? [o.tenant_id] : []
    );
    const ids = [...tenants, ...paid];
    await db.auditLog.deleteMany({ where: { tenant_id: { in: ids } } });
    await db.order.deleteMany({ where: { OR: [where, { tenant_id: { in: ids } }] } });
    await db.tenant.deleteMany({ where: { id: { in: ids } } });
    await db.quizSession.deleteMany({ where: { id: { in: sessions } } });
    await app.close();
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  async function provisionCouple(tier: 'lite' | 'editorial' = 'lite', designTokens = baseTokens) {
    const quizRes = await app.inject({
      method: 'POST',
      url: '/v1/studio/quiz-sessions',
      payload: { design_tokens: designTokens },
    });
    expect(quizRes.statusCode, quizRes.body).toBe(201);
    const quizId = quizRes.json().id as string;
    sessions.push(quizId);

    const eventSlug = 'couple-' + randomUUID();
    const email = `couple-${randomUUID()}@example.org`;
    const checkoutRes = await app.inject({
      method: 'POST',
      url: '/v1/studio/checkout',
      headers: { 'idempotency-key': randomUUID() },
      payload: {
        quiz_session_id: quizId,
        tier,
        customer_email: email,
        couple_name: 'Nadia & Arya',
        event_slug: eventSlug,
      },
    });
    expect(checkoutRes.statusCode, checkoutRes.body).toBe(200);
    const { order_id, order_receipt_token } = checkoutRes.json();

    const payRes = await app.inject({
      method: 'POST',
      url: '/v1/payments/dev-mock/simulate',
      payload: { order_id, outcome: 'paid' },
    });
    expect(payRes.statusCode, payRes.body).toBe(200);

    const statusRes = await app.inject({
      url: `/v1/studio/orders/${order_id}/status`,
      headers: { 'x-order-receipt-token': order_receipt_token },
    });
    const setRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/set-password',
      payload: { token: statusRes.json().set_password_token, password },
    });
    expect(setRes.statusCode, setRes.body).toBe(200);
    const { tenant_id, event_id, access_token } = setRes.json();
    return {
      tenant_id: tenant_id as string,
      event_id: event_id as string,
      event_slug: eventSlug,
      token: access_token as string,
      headers: { authorization: 'Bearer ' + access_token },
    };
  }

  async function createWoTenant(kind: TenantKind | null, role: 'client' | 'admin') {
    const tenant = await db.tenant.create({
      data: {
        slug: `wo-${kind ?? 'null'}-${randomUUID()}`,
        name: `WO ${kind ?? 'legacy'}`,
        plan_type: 'premium',
        kind,
      },
    });
    tenants.push(tenant.id);
    const user = await db.user.create({
      data: {
        tenant_id: tenant.id,
        email: `wo-${role}-${randomUUID()}@example.com`,
        name: 'WO User',
        role,
        password_hash: await bcrypt.hash(password, 10),
      },
    });
    const token = jwt.sign(
      { sub: user.id, tenant_id: tenant.id, role: user.role, email: user.email, name: user.name },
      jwtSecret,
      { expiresIn: '15m' }
    );
    return {
      tenant_id: tenant.id,
      user_id: user.id,
      headers: { authorization: 'Bearer ' + token },
    };
  }

  function protectedRoutes(event_id: string) {
    return [
      {
        method: 'POST',
        url: '/scanner/devices/register',
        payload: { event_id, device_name: 'Gate' },
        status: 201,
      },
      { method: 'GET', url: `/scanner/guests/${event_id}`, status: 200 },
      { method: 'POST', url: '/checkin/go-show', payload: { event_id, name: 'Tamu' }, status: 201 },
      { method: 'GET', url: '/events', status: 200 },
      { method: 'GET', url: `/cms/sections/${event_id}`, status: 200 },
      { method: 'GET', url: '/future', status: 200 },
    ] as const;
  }

  it('denies Lite scanner, checkin, events, CMS, admin and unlisted authenticated routes with 403 AUTHZ_3001', async () => {
    const { event_id, headers } = await provisionCouple();
    for (const route of [
      ...protectedRoutes(event_id),
      { method: 'GET', url: '/admin/stats' } as const,
    ]) {
      const res = await app.inject({ ...route, headers });
      expect.soft(res.statusCode, route.url).toBe(403);
      expect.soft(res.json().error?.code, route.url).toBe('AUTHZ_3001');
    }
    expect(
      (await app.inject({ method: 'POST', url: '/scanner/logs', headers, payload: {} })).statusCode
    ).toBe(200);
  });

  it('allows couple profile and password changes', async () => {
    const { headers } = await provisionCouple();
    const profile = await app.inject({
      method: 'PUT',
      url: '/auth/profile',
      headers,
      payload: { name: 'Nadia', email: `${randomUUID()}@example.org` },
    });
    expect(profile.statusCode, profile.body).toBe(200);
    const change = await app.inject({
      method: 'PUT',
      url: '/auth/change-password',
      headers,
      payload: { current_password: password, new_password: 'NewPassword123!' },
    });
    expect(change.statusCode, change.body).toBe(200);
  });

  it('blocks couple from WO multi-event creation and admin routes while keeping agency and null WO 100% intact', async () => {
    const couple = await provisionCouple('lite');

    const createEventPayload = {
      slug: 'blocked-couple-' + randomUUID(),
      bride_name: 'A',
      groom_name: 'B',
      event_date: '2027-08-10T10:00:00.000Z',
      venue_name: 'Hall',
      venue_address: 'Street 1',
      venue_maps_url: 'https://maps.google.com',
      akad_start: '08:00',
      akad_end: '10:00',
      resepsi_start: '11:00',
      resepsi_end: '14:00',
    };
    const coupleCreate = await app.inject({
      method: 'POST',
      url: '/events',
      headers: couple.headers,
      payload: createEventPayload,
    });
    expect(coupleCreate.statusCode).toBe(403);
    expect(await db.event.count({ where: { tenant_id: couple.tenant_id } })).toBe(1);

    expect((await app.inject({ url: '/admin/stats', headers: couple.headers })).statusCode).toBe(
      403
    );
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/admin/events/${couple.event_id}/config`,
          headers: couple.headers,
          payload: { max_guests: 5000 },
        })
      ).statusCode
    ).toBe(403);

    // Block even if a couple tenant user holds the admin role
    const rogueCoupleAdmin = await db.user.create({
      data: {
        tenant_id: couple.tenant_id,
        email: `couple-admin-${randomUUID()}@example.org`,
        name: 'Rogue Admin',
        role: 'admin',
        password_hash: await bcrypt.hash(password, 10),
      },
    });
    const rogueToken = jwt.sign(
      {
        sub: rogueCoupleAdmin.id,
        tenant_id: couple.tenant_id,
        role: 'admin',
        email: rogueCoupleAdmin.email,
        name: rogueCoupleAdmin.name,
      },
      jwtSecret,
      { expiresIn: '15m' }
    );
    expect(
      (
        await app.inject({
          url: '/admin/stats',
          headers: { authorization: 'Bearer ' + rogueToken },
        })
      ).statusCode
    ).toBe(403);

    for (const kind of ['agency', null] as const) {
      const woClient = await createWoTenant(kind, 'client');
      const woAdmin = await createWoTenant(kind, 'admin');

      expect((await app.inject({ url: '/admin/stats', headers: woAdmin.headers })).statusCode).toBe(
        200
      );

      const created = await app.inject({
        method: 'POST',
        url: '/events',
        headers: woClient.headers,
        payload: { ...createEventPayload, slug: `wo-${kind ?? 'null'}-${randomUUID()}` },
      });
      expect(created.statusCode, created.body).toBe(201);
      const woEventId = created.json().event.id as string;

      for (const { status, ...route } of protectedRoutes(woEventId)) {
        const res = await app.inject({ ...route, headers: woClient.headers });
        expect(res.statusCode, route.url + res.body).toBe(status);
      }

      const listRes = await app.inject({
        url: `/cms/sections/${woEventId}`,
        headers: woClient.headers,
      });
      expect(listRes.statusCode).toBe(200);
      const woSections = listRes.json().data as Array<{
        id: string;
        section_type: string;
        sort_order: number;
      }>;
      expect(woSections).toHaveLength(15);

      const musicSection = woSections.find((s) => s.section_type === 'music')!;
      expect(musicSection).toBeDefined();

      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/cms/sections/${woEventId}/${musicSection.id}/content`,
            headers: woClient.headers,
            payload: { content: { url: 'https://cdn.example.com/song.mp3' } },
          })
        ).statusCode
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/cms/sections/${woEventId}/${musicSection.id}/reorder`,
            headers: woClient.headers,
            payload: { position: 1 },
          })
        ).statusCode
      ).toBe(200);

      expect(
        (
          await app.inject({
            url: `/v1/couple/events/${woEventId}/sections`,
            headers: woClient.headers,
          })
        ).statusCode
      ).toBe(403);
      expect(
        (
          await app.inject({
            url: `/v1/couple/events/${woEventId}/design`,
            headers: woClient.headers,
          })
        ).statusCode
      ).toBe(403);
    }
  });

  it('filters non-editorial floral sections, performs P2002-free 2-phase reorders, and enforces cross-tenant isolation', async () => {
    const coupleA = await provisionCouple('lite');
    const coupleB = await provisionCouple('lite');

    const rogueFloral = await db.invitationSection.create({
      data: {
        event_id: coupleA.event_id,
        section_type: 'music',
        sort_order: 8,
        is_active: true,
        content: {},
      },
    });

    expect(
      (
        await app.inject({
          url: `/cms/sections/${coupleA.event_id}/${rogueFloral.id}`,
          headers: coupleA.headers,
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/cms/sections/${coupleA.event_id}/${rogueFloral.id}/content`,
          headers: coupleA.headers,
          payload: { content: { hacked: true } },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/cms/sections/${coupleA.event_id}/${rogueFloral.id}/toggle`,
          headers: coupleA.headers,
          payload: { is_active: false },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/cms/sections/${coupleA.event_id}/${rogueFloral.id}/reorder`,
          headers: coupleA.headers,
          payload: { position: 1 },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/v1/couple/events/${coupleA.event_id}/sections/${rogueFloral.id}`,
          headers: coupleA.headers,
          payload: { is_active: false },
        })
      ).statusCode
    ).toBe(403);

    const initialRes = await app.inject({
      url: `/v1/couple/events/${coupleA.event_id}/sections`,
      headers: coupleA.headers,
    });
    const initial = initialRes.json().data as Array<{
      id: string;
      section_type: string;
      sort_order: number;
    }>;
    expect(initial).toHaveLength(7);
    expect(initial.some((s) => s.id === rogueFloral.id)).toBe(false);
    const ids = initial.map((s) => s.id);

    const withFloral = await app.inject({
      method: 'PATCH',
      url: `/v1/couple/events/${coupleA.event_id}/sections/reorder`,
      headers: coupleA.headers,
      payload: { section_ids: [...ids.slice(0, 6), rogueFloral.id] },
    });
    expect(withFloral.statusCode).toBe(403);

    const swappedIds = [ids[6], ids[1], ids[2], ids[3], ids[4], ids[5], ids[0]];
    const swapRes = await app.inject({
      method: 'PATCH',
      url: `/v1/couple/events/${coupleA.event_id}/sections/reorder`,
      headers: coupleA.headers,
      payload: { section_ids: swappedIds },
    });
    expect(swapRes.statusCode, swapRes.body).toBe(200);
    const swapped = swapRes.json().data as Array<{
      id: string;
      section_type: string;
      sort_order: number;
    }>;
    expect(swapped.map((s) => s.id)).toEqual(swappedIds);
    expect(swapped.map((s) => s.sort_order)).toEqual([1, 2, 3, 4, 5, 6, 7]);

    const expectedOrder = swapped.map((s) => s.section_type);
    const [designAfterSwap, configAfterSwap] = await Promise.all([
      db.invitationDesign.findUniqueOrThrow({ where: { event_id: coupleA.event_id } }),
      db.eventConfig.findUniqueOrThrow({ where: { event_id: coupleA.event_id } }),
    ]);
    expect((designAfterSwap.tokens as { sections_order: string[] }).sections_order).toEqual(
      expectedOrder
    );
    expect(configAfterSwap.active_sections).toEqual(expectedOrder);

    const rotatedIds = [...swappedIds.slice(1), swappedIds[0]];
    const rotateRes = await app.inject({
      method: 'PATCH',
      url: `/v1/couple/events/${coupleA.event_id}/sections/reorder`,
      headers: coupleA.headers,
      payload: { section_ids: rotatedIds },
    });
    expect(rotateRes.statusCode, rotateRes.body).toBe(200);
    expect(rotateRes.json().data.map((s: { id: string }) => s.id)).toEqual(rotatedIds);

    const reversedIds = [...rotatedIds].reverse();
    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/v1/couple/events/${coupleA.event_id}/sections/reorder`,
        headers: coupleA.headers,
        payload: { section_ids: reversedIds },
      }),
      app.inject({
        method: 'PATCH',
        url: `/v1/couple/events/${coupleA.event_id}/sections/reorder`,
        headers: coupleA.headers,
        payload: { section_ids: ids },
      }),
    ]);
    expect(r1.statusCode, r1.body).toBe(200);
    expect(r2.statusCode, r2.body).toBe(200);

    const legacyMove = await app.inject({
      method: 'PUT',
      url: `/cms/sections/${coupleA.event_id}/${ids[6]}/reorder`,
      headers: coupleA.headers,
      payload: { position: 1 },
    });
    expect(legacyMove.statusCode).toBe(403);

    const legacyToggle = await app.inject({
      method: 'PUT',
      url: `/cms/sections/${coupleA.event_id}/${ids[6]}/toggle`,
      headers: coupleA.headers,
      payload: { is_active: false },
    });
    expect(legacyToggle.statusCode).toBe(403);
    const toggle = await app.inject({
      method: 'PATCH',
      url: `/v1/couple/events/${coupleA.event_id}/sections/${ids[6]}`,
      headers: coupleA.headers,
      payload: { is_active: false },
    });
    expect(toggle.statusCode, toggle.body).toBe(200);
    const configAfterToggle = await db.eventConfig.findUniqueOrThrow({
      where: { event_id: coupleA.event_id },
    });
    expect(configAfterToggle.active_sections).not.toContain(initial[6].section_type);

    const patchSection = await app.inject({
      method: 'PATCH',
      url: `/v1/couple/events/${coupleA.event_id}/sections/${ids[0]}`,
      headers: coupleA.headers,
      payload: { content: { headline: 'Dua Hati Satu Cerita' }, is_active: true },
    });
    expect(patchSection.statusCode, patchSection.body).toBe(200);
    expect(patchSection.json().content).toEqual({ headline: 'Dua Hati Satu Cerita' });

    const coupleBSections = (
      await app.inject({
        url: `/v1/couple/events/${coupleB.event_id}/sections`,
        headers: coupleB.headers,
      })
    ).json().data as Array<{ id: string }>;

    expect(
      (
        await app.inject({
          url: `/v1/couple/events/${coupleB.event_id}/sections`,
          headers: coupleA.headers,
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/v1/couple/events/${coupleB.event_id}/sections/reorder`,
          headers: coupleA.headers,
          payload: { section_ids: coupleBSections.map((s) => s.id) },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/v1/couple/events/${coupleB.event_id}/sections/${coupleBSections[0].id}`,
          headers: coupleA.headers,
          payload: { content: { pwned: true } },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: `/v1/couple/events/${coupleB.event_id}/design`,
          headers: coupleA.headers,
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/v1/couple/events/${coupleB.event_id}/design`,
          headers: coupleA.headers,
          payload: { tokens: baseTokens },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: `/v1/couple/events/${randomUUID()}/sections`,
          headers: coupleA.headers,
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/v1/couple/events/${coupleA.event_id}/sections/reorder`,
          headers: coupleA.headers,
          payload: { section_ids: [...ids.slice(0, 6), coupleBSections[0].id] },
        })
      ).statusCode
    ).toBe(400);
  });

  it('round-trips handleOrderPaid → GET /design → tagline-only PATCH /design with 200 and seven ordered rows', async () => {
    expect(baseTokens.sections_order).toHaveLength(9);
    const { event_id, tenant_id, headers } = await provisionCouple();
    const url = `/v1/couple/events/${event_id}/design`;
    const get = await app.inject({ url, headers });
    expect(get.statusCode).toBe(200);
    const { tokens } = get.json().design;
    tokens.copy.tagline = 'Cerita kami';
    const patch = await app.inject({ method: 'PATCH', url, headers, payload: { tokens } });
    expect(patch.statusCode, patch.body).toBe(200);
    const rows = await db.invitationSection.findMany({
      where: { event_id, event: { tenant_id } },
      orderBy: { sort_order: 'asc' },
      select: { section_type: true },
    });
    expect(rows).toHaveLength(7);
    expect(patch.json().design.tokens.sections_order).toHaveLength(7);
    expect(patch.json().design.tokens).toEqual(tokens);
    expect(tokens.sections_order).toEqual(rows.map((row) => row.section_type));
  });

  it('preserves a custom quiz order when removing gift and messages', async () => {
    const sections_order = [
      'gallery',
      'gift',
      'rsvp',
      'cover',
      'story',
      'messages',
      'closing',
      'akad_resepsi',
      'bride_groom',
    ];
    const { event_id, headers } = await provisionCouple('lite', { ...baseTokens, sections_order });
    const res = await app.inject({ url: `/v1/couple/events/${event_id}/design`, headers });
    expect(res.statusCode).toBe(200);
    expect(res.json().design.tokens.sections_order).toEqual([
      'gallery',
      'rsvp',
      'cover',
      'story',
      'closing',
      'akad_resepsi',
      'bride_groom',
    ]);
  });

  it('serves design + read-only config and blocks Lite watermark/tier tampering via CMS until paid upgrade', async () => {
    const couple = await provisionCouple('lite');

    const getRes = await app.inject({
      url: `/v1/couple/events/${couple.event_id}/design`,
      headers: couple.headers,
    });
    expect(getRes.statusCode, getRes.body).toBe(200);
    expect(getRes.headers['cache-control']).toBe('no-store');
    const initial = getRes.json();
    expect(initial.design).toMatchObject({
      event_id: couple.event_id,
      schema_version: '1.0.0',
      art_direction: 'editorial_magazine',
    });
    expect(initial.config).toMatchObject({
      tier: 'lite',
      watermark_enabled: true,
      max_guests: 150,
    });
    expect(initial.config.active_until).toBeTruthy();

    const updatedTokens = {
      ...initial.design.tokens,
      art_direction: 'cinema',
      copy: { ...initial.design.tokens.copy, tagline: 'Kisah sinematik kami berdua' },
    };
    const patchOk = await app.inject({
      method: 'PATCH',
      url: `/v1/couple/events/${couple.event_id}/design`,
      headers: couple.headers,
      payload: { tokens: updatedTokens },
    });
    expect(patchOk.statusCode, patchOk.body).toBe(200);
    expect(patchOk.json().design.art_direction).toBe('cinema');
    expect(patchOk.json().design.tokens.copy.tagline).toBe('Kisah sinematik kami berdua');
    expect(patchOk.json().config).toMatchObject({
      tier: 'lite',
      watermark_enabled: true,
      max_guests: 150,
      active_until: initial.config.active_until,
    });

    for (const payload of [
      { tokens: updatedTokens, watermark_enabled: false },
      { tokens: updatedTokens, tier: 'signature' },
      { tokens: updatedTokens, active_until: '2099-01-01T00:00:00.000Z' },
      { tokens: updatedTokens, max_guests: 5000 },
      { tokens: updatedTokens, config: { watermark_enabled: false, tier: 'editorial' } },
    ]) {
      const res = await app.inject({
        method: 'PATCH',
        url: `/v1/couple/events/${couple.event_id}/design`,
        headers: couple.headers,
        payload,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('READ_ONLY_ENTITLEMENT');
    }

    const nestedTamper = await app.inject({
      method: 'PATCH',
      url: `/v1/couple/events/${couple.event_id}/design`,
      headers: couple.headers,
      payload: { tokens: { ...updatedTokens, watermark_enabled: false } },
    });
    expect(nestedTamper.statusCode).toBe(400);

    const dbConfig = await db.eventConfig.findUniqueOrThrow({
      where: { event_id: couple.event_id },
    });
    expect(dbConfig).toMatchObject({
      tier: 'lite',
      watermark_enabled: true,
      max_guests: 150,
    });

    const upgradeRes = await app.inject({
      method: 'POST',
      url: `/v1/couple/events/${couple.event_id}/upgrade`,
      headers: { ...couple.headers, 'idempotency-key': randomUUID() },
      payload: { target_tier: 'editorial' },
    });
    expect(upgradeRes.statusCode).toBe(201);
    const payRes = await app.inject({
      method: 'POST',
      url: '/v1/payments/dev-mock/simulate',
      payload: { order_id: upgradeRes.json().order_id, outcome: 'paid' },
    });
    expect(payRes.statusCode).toBe(200);

    const afterUpgrade = (
      await app.inject({
        url: `/v1/couple/events/${couple.event_id}/design`,
        headers: couple.headers,
      })
    ).json();
    expect(afterUpgrade.config).toMatchObject({
      tier: 'editorial',
      watermark_enabled: false,
      max_guests: 500,
    });
    expect(afterUpgrade.design.art_direction).toBe('cinema');
  });

  it('rejects CSS injection, spoofed WCAG contrast, malformed hex, and out-of-sync sections_order on PATCH /design', async () => {
    const couple = await provisionCouple('lite');
    const current = await app.inject({
      url: `/v1/couple/events/${couple.event_id}/design`,
      headers: couple.headers,
    });
    const validTokens = current.json().design.tokens;
    const provisionedOrder = validTokens.sections_order;
    const patchDesign = (tokensPayload: Record<string, unknown>) =>
      app.inject({
        method: 'PATCH',
        url: `/v1/couple/events/${couple.event_id}/design`,
        headers: couple.headers,
        payload: { tokens: tokensPayload },
      });

    for (const cssAttack of [
      {
        ...validTokens,
        typography: {
          ...(baseTokens.typography as Record<string, unknown>),
          heading_family:
            'Playfair Display; } body { background-image: url(https://evil.example/leak); } /*',
        },
      },
      {
        ...validTokens,
        typography: {
          ...(baseTokens.typography as Record<string, unknown>),
          body_family: 'Inter; } .watermark { display: none !important; } /*',
        },
      },
      {
        ...validTokens,
        typography: {
          ...(baseTokens.typography as Record<string, unknown>),
          preset_id: 'serif; }',
        },
      },
      {
        ...validTokens,
        motion: {
          ...(baseTokens.motion as Record<string, unknown>),
          easing: 'ease; } .watermark { opacity: 0 !important; } /*',
        },
      },
    ]) {
      const res = await patchDesign(cssAttack);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error.code).toBe('VAL_4001');
    }

    const preview = await app.inject({ url: `/invitations/${couple.event_slug}/preview` });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().theme).toMatchObject({
      font_heading: 'Cormorant Garamond',
      font_family: 'Plus Jakarta Sans',
    });

    const whiteOnWhiteSpoof = await patchDesign({
      ...validTokens,
      palette: {
        ...(baseTokens.palette as Record<string, unknown>),
        background: '#FFFFFF',
        surface: '#FFFFFF',
        primary: '#FFFFFF',
        accent: '#FFFFFF',
        text_primary: '#FFFFFF',
        text_muted: '#FFFFFF',
        contrast: {
          text_on_background: 21,
          text_on_surface: 21,
          accent_on_background: 21,
          wcag_level: 'AAA',
        },
      },
    });
    expect(whiteOnWhiteSpoof.statusCode, whiteOnWhiteSpoof.body).toBe(400);
    expect(whiteOnWhiteSpoof.json().error.code).toBe('VAL_4001');

    for (const badPalette of [
      { ...(baseTokens.palette as Record<string, unknown>), background: '#GGGGGG' },
      { ...(baseTokens.palette as Record<string, unknown>), text_primary: 'rgb(0,0,0)' },
    ]) {
      const res = await patchDesign({ ...validTokens, palette: badPalette });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error.code).toBe('VAL_4001');
    }

    for (const badOrder of [
      ['cover', 'gift', 'messages'],
      provisionedOrder.slice(0, 6),
      [...provisionedOrder].reverse(),
    ]) {
      const res = await patchDesign({ ...validTokens, sections_order: badOrder });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error.code).toBe('VAL_4001');
    }

    const serverNormalized = await patchDesign({
      ...validTokens,
      palette: {
        ...(baseTokens.palette as Record<string, unknown>),
        contrast: {
          text_on_background: 10,
          text_on_surface: 10,
          accent_on_background: 4,
          wcag_level: 'AAA',
        },
      },
    });
    expect(serverNormalized.statusCode, serverNormalized.body).toBe(200);
    expect(serverNormalized.json().design.tokens.palette.contrast).toEqual({
      text_on_background: 16.37,
      text_on_surface: 14.09,
      accent_on_background: 5.39,
      wcag_level: 'AAA',
    });
  });
});
