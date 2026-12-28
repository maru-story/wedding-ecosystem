import { expect, it, vi } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import Fastify from 'fastify';

it.skipIf(!process.env.DATABASE_URL || process.env.REQUIRE_DB_INTEGRATION !== '1')(
  'provisions once, handles collisions and rotates only usable credentials',
  async () => {
    const {
      prisma: db,
      TENANT_ISOLATION_FIXTURES: F,
      assertSafeSeedEnvironment,
    } = await import('@wedding/db');
    assertSafeSeedEnvironment({
      databaseUrl: process.env.DATABASE_URL!,
      nodeEnv: process.env.NODE_ENV!,
    });
    const { studioRoutes } = await import('./studio');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PAYMENT_ADAPTER', 'dev_mock');
    const blocked = Fastify().register(studioRoutes, { db, secret: randomUUID() });
    await expect(blocked.ready()).rejects.toThrow('DevMock is disabled');
    vi.stubEnv('PAYMENT_ADAPTER', undefined);
    const production = Fastify().register(studioRoutes, { db, secret: randomUUID() });
    expect(
      (await production.inject({ method: 'POST', url: '/v1/payments/dev-mock/simulate' }))
        .statusCode
    ).toBe(404);
    await production.close();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PAYMENT_ADAPTER', 'dev_mock');
    const app = Fastify();
    app.register(studioRoutes, { db, secret: randomUUID() });
    const slug = 'wedding-' + randomUUID();
    const post = (url: string, payload: object, key = randomUUID()) =>
      app.inject({ method: 'POST', url, payload, headers: { 'idempotency-key': key } });
    const pay = (order_id: string, outcome = 'paid') =>
      post('/v1/payments/dev-mock/simulate', { order_id, outcome });
    const sessions: string[] = [];
    try {
      for (const collision of [false, true]) {
        const quiz = await post('/v1/studio/quiz-sessions', {
          design_tokens: F.coupleA.designTokens,
        });
        expect(quiz.statusCode, quiz.body).toBe(201);
        const id = quiz.json().id;
        sessions.push(id);
        const input = {
          quiz_session_id: id,
          tier: 'lite',
          couple_name: 'A & B',
          customer_email: 'couple@example.org',
          event_slug: slug,
          ...(collision ? { event_date: '2027-06-20T10:00:00+07:00' } : {}),
        };
        for (const outcome of ['failed', 'expired']) {
          const attempt = await post('/v1/studio/checkout', input);
          const failedId = attempt.json().order_id;
          expect((await pay(failedId, outcome)).statusCode).toBe(200);
          expect((await pay(failedId, outcome)).statusCode).toBe(200);
          expect((await pay(failedId)).statusCode).toBe(409);
        }
        const stale = await post('/v1/studio/checkout', input);
        const staleId = stale.json().order_id;
        await db.order.update({
          where: { id: staleId },
          data: { created_at: new Date(Date.now() - 86_400_001) },
        });
        expect((await pay(staleId)).statusCode).toBe(409);
        const key = randomUUID();
        const checkout = () => post('/v1/studio/checkout', input, key);
        const [first, second] = await Promise.all([checkout(), checkout()]);
        expect(first.statusCode, first.body).toBe(200);
        expect(second.json()).toEqual(first.json());
        const { order_id, order_receipt_token } = first.json();
        expect(first.json().amount_due).toBe(99000);
        expect(
          (await post('/v1/studio/checkout', { ...input, tier: 'signature' }, key)).statusCode
        ).toBe(409);
        await db.quizSession.update({
          where: { id },
          data: { expires_at: new Date(Date.now() - 1), status: collision ? 'expired' : 'draft' },
        });
        expect((await app.inject('/v1/studio/quiz-sessions/' + id)).statusCode).toBe(410);
        expect((await post('/v1/studio/checkout', input)).statusCode).toBe(410);
        const status = async () =>
          (
            await app.inject({
              url: '/v1/studio/orders/' + order_id + '/status',
              headers: { 'x-order-receipt-token': order_receipt_token },
            })
          ).json();
        expect(await status()).not.toHaveProperty('set_password_token');
        for (const res of await Promise.all([pay(order_id), pay(order_id), pay(order_id)]))
          expect(res.statusCode, res.body).toBe(200);
        await pay(order_id, 'failed');
        expect((await checkout()).json()).toEqual(first.json());
        expect((await post('/v1/studio/checkout', input)).statusCode).toBe(409);
        expect(await db.order.count({ where: { idempotency_key: key } })).toBe(1);
        const order = await db.order.findUniqueOrThrow({ where: { id: order_id } });
        expect(order.status).toBe('paid');
        const tenant_id = order.tenant_id!,
          event_id = order.event_id!;
        expect(await db.tenant.count({ where: { slug: 'couple-' + order_id } })).toBe(1);
        expect(await db.user.count({ where: { tenant_id } })).toBe(1);
        if (collision)
          expect(
            (
              await db.event.findUniqueOrThrow({ where: { id: event_id, tenant_id } })
            ).event_date.toISOString()
          ).toBe('2027-06-20T03:00:00.000Z');
        expect(await db.event.count({ where: { tenant_id } })).toBe(1);
        expect(
          await db.invitationDesign.count({ where: { tenant_id, source_quiz_session_id: id } })
        ).toBe(1);
        expect(await db.invitationSection.count({ where: { event_id } })).toBe(7);
        const configs = await db.eventConfig.findMany({ where: { event_id } });
        expect(configs).toHaveLength(1);
        expect(configs[0]).toMatchObject({
          tier: 'lite',
          max_guests: 150,
          watermark_enabled: true,
          theme_config: {
            invitation: {
              primary_color: F.coupleA.designTokens.palette.primary,
              font_heading: F.coupleA.designTokens.typography.heading_family,
            },
          },
        });
        expect(configs[0].active_until!.getTime() - order.paid_at!.getTime()).toBe(90 * 86400000);
        expect(await db.quizSession.findUnique({ where: { id, tenant_id } })).toMatchObject({
          status: 'converted',
          event_id,
        });
        expect(
          Object.keys((configs[0].theme_config as { invitation: object }).invitation)
        ).toHaveLength(8);
        expect(
          await db.auditLog.count({ where: { tenant_id, action: 'event.slug_collision' } })
        ).toBe(Number(collision));
        const before = await status(),
          after = await status();
        expect(after.event_slug).toBe(collision ? slug + '-' + order_id : slug);
        expect(after.set_password_token).toBeTruthy();
        expect(after.set_password_token).not.toBe(before.set_password_token);
        const setup = await db.userPasswordSetupToken.findFirstOrThrow({ where: { tenant_id } });
        expect(setup.token_hash).toBe(
          createHash('sha256').update(after.set_password_token).digest('hex')
        );
        expect(setup.expires_at.getTime() - order.paid_at!.getTime()).toBe(86400000);
        expect(JSON.stringify([order, setup])).not.toContain(after.set_password_token);
        for (const data of [{ used_at: new Date() }, { used_at: null, expires_at: new Date(0) }]) {
          await db.userPasswordSetupToken.update({ where: { id: setup.id, tenant_id }, data });
          expect(await status()).not.toHaveProperty('set_password_token');
        }
        await db.userPasswordSetupToken.update({
          where: { id: setup.id, tenant_id },
          data: { expires_at: setup.expires_at },
        });
        await db.user.update({
          where: { id: setup.user_id, tenant_id },
          data: { password_hash: 'changed' },
        });
        expect(await status()).not.toHaveProperty('set_password_token');
      }
    } finally {
      const where = { quiz_session_id: { in: sessions } };
      const ids = (await db.order.findMany({ where })).flatMap((o) =>
        o.tenant_id ? [o.tenant_id] : []
      );
      await db.auditLog.deleteMany({ where: { tenant_id: { in: ids } } });
      await db.order.deleteMany({ where });
      await db.tenant.deleteMany({ where: { id: { in: ids } } });
      await db.quizSession.deleteMany({ where: { id: { in: sessions } } });
      await app.close();
      await db.$disconnect();
      vi.unstubAllEnvs();
    }
  },
  30000
);
