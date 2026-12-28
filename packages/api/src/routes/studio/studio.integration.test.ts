import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import bcrypt from 'bcrypt';
import type { PrismaClient } from '@wedding/db';

const skipLive = !process.env.DATABASE_URL || process.env.REQUIRE_DB_INTEGRATION !== '1';

afterAll(async () => {
  if (skipLive) return;
  const { prisma } = await import('@wedding/db');
  await prisma.$disconnect();
});

it.skipIf(skipLive)(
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
          customer_email: 'couple-' + randomUUID() + '@example.org',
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
      vi.unstubAllEnvs();
    }
  },
  30000
);

describe.skipIf(skipLive)('studio email uniqueness against live accounts', () => {
  let db: PrismaClient;
  let app: FastifyInstance;
  let designTokens: object;
  const sessions: string[] = [];
  const tenants: string[] = [];
  const password = 'Password123!';

  beforeAll(async () => {
    const mod = await import('@wedding/db');
    db = mod.prisma;
    designTokens = mod.TENANT_ISOLATION_FIXTURES.coupleA.designTokens;
    mod.assertSafeSeedEnvironment({
      databaseUrl: process.env.DATABASE_URL!,
      nodeEnv: process.env.NODE_ENV!,
    });
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PAYMENT_ADAPTER', 'dev_mock');
    const { studioRoutes } = await import('./studio');
    const { authRoutes } = await import('../auth');
    const { auth } = await import('../../plugins/auth');
    const jwtSecret = randomUUID();
    app = Fastify();
    app.register(auth, { jwtSecret });
    app.register(authRoutes, {
      prefix: '/auth',
      prisma: db,
      jwtSecret,
      refreshSecret: randomUUID(),
    });
    app.register(studioRoutes, { db, secret: randomUUID() });
    await app.ready();
  });

  afterAll(async () => {
    const where = { quiz_session_id: { in: sessions } };
    const paid = (await db.order.findMany({ where })).flatMap((o) =>
      o.tenant_id ? [o.tenant_id] : []
    );
    const ids = [...tenants, ...paid];
    await db.auditLog.deleteMany({ where: { tenant_id: { in: ids } } });
    await db.order.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: { in: ids } } });
    await db.quizSession.deleteMany({ where: { id: { in: sessions } } });
    await app.close();
    vi.unstubAllEnvs();
  });

  const request = (method: 'POST' | 'PUT', url: string, payload: object, token?: string) =>
    app.inject({
      method,
      url,
      payload,
      headers: token ? { authorization: 'Bearer ' + token } : {},
    });
  const login = (email: string, pass = password) =>
    request('POST', '/auth/login', { email, password: pass });
  async function quiz() {
    const res = await request('POST', '/v1/studio/quiz-sessions', { design_tokens: designTokens });
    expect(res.statusCode, res.body).toBe(201);
    sessions.push(res.json().id);
    return res.json().id as string;
  }
  const checkout = (quiz_session_id: string, customer_email: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/studio/checkout',
      headers: { 'idempotency-key': randomUUID() },
      payload: {
        quiz_session_id,
        tier: 'lite',
        customer_email,
        couple_name: 'A & B',
        event_slug: 'wedding-' + randomUUID(),
      },
    });
  const users = async (email: string) => {
    const rows = await db.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::int AS count FROM users WHERE lower(trim(email)) = ${email.trim().toLowerCase()}`;
    return rows[0].count;
  };
  function expectEmailTaken(res: { statusCode: number; json(): { error: { code: string } } }) {
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('EMAIL_ALREADY_REGISTERED');
  }

  it('(A) rejects an existing live account email and keeps that account working', async () => {
    const email = 'wo-' + randomUUID() + '@example.com';
    const username = 'wo-alias-' + randomUUID() + '@example.com';
    const tenant = await db.tenant.create({ data: { slug: 'wo-' + randomUUID(), name: 'WO' } });
    tenants.push(tenant.id);
    await db.user.create({
      data: {
        tenant_id: tenant.id,
        email,
        username,
        name: 'Live WO',
        role: 'wo',
        password_hash: await bcrypt.hash(password, 10),
      },
    });
    const id = await quiz();
    expectEmailTaken(await checkout(id, '  ' + email.toUpperCase() + ' '));
    expectEmailTaken(await checkout(id, username.toUpperCase()));
    expect(await db.order.count({ where: { quiz_session_id: id } })).toBe(0);
    expect(await users(email)).toBe(1);
    const session = await login(email);
    expect(session.statusCode, session.body).toBe(200);
    const token = session.json().tokens.access_token;
    const profile = await request('PUT', '/auth/profile', { name: 'Live WO', email }, token);
    expect(profile.statusCode, profile.body).toBe(200);
    const next = 'NewPassword456!';
    const change = await request(
      'PUT',
      '/auth/change-password',
      { current_password: password, new_password: next },
      token
    );
    expect(change.statusCode, change.body).toBe(200);
    expect((await login(email, next)).statusCode).toBe(200);
  });

  it('(B) rejects a second purchase for a provisioned couple email', async () => {
    const email = 'couple-' + randomUUID() + '@example.org';
    const first = await checkout(await quiz(), email);
    expect(first.statusCode, first.body).toBe(200);
    const order_id = first.json().order_id;
    const paid = await request('POST', '/v1/payments/dev-mock/simulate', {
      order_id,
      outcome: 'paid',
    });
    expect(paid.statusCode, paid.body).toBe(200);
    // Set-password belongs to MAR-15; emulate its effect on the provisioned owner.
    const { tenant_id } = await db.order.findUniqueOrThrow({ where: { id: order_id } });
    await db.user.updateMany({
      where: { tenant_id: tenant_id! },
      data: { password_hash: await bcrypt.hash(password, 10) },
    });
    await db.userPasswordSetupToken.updateMany({
      where: { tenant_id: tenant_id! },
      data: { used_at: new Date() },
    });
    expect((await login(email)).statusCode).toBe(200);
    const second = await quiz();
    expectEmailTaken(await checkout(second, email.toUpperCase()));
    expect(await db.order.count({ where: { quiz_session_id: second } })).toBe(0);
    expect(await users(email)).toBe(1);
    expect((await login(email)).statusCode).toBe(200);
  });

  it('(C) lets exactly one of two concurrent checkouts claim an email', async () => {
    const email = 'race-' + randomUUID() + '@example.org';
    const ids = [await quiz(), await quiz()];
    const results = await Promise.all([
      checkout(ids[0], email),
      checkout(ids[1], ' ' + email.toUpperCase() + ' '),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expectEmailTaken(results.find((r) => r.statusCode === 409)!);
    expect(await db.order.count({ where: { quiz_session_id: { in: ids } } })).toBe(1);
  });

  it('(D) treats underscores literally and prevents ILIKE wildcard collisions or probes', async () => {
    const domain = randomUUID().slice(0, 8) + '.example.com';
    const tenant = await db.tenant.create({ data: { slug: 'wild-' + randomUUID(), name: 'Wild' } });
    tenants.push(tenant.id);
    const hash = await bcrypt.hash(password, 10);
    await db.user.createMany({
      data: [
        {
          tenant_id: tenant.id,
          email: `budi.santoso@${domain}`,
          name: 'Budi Dot',
          role: 'client',
          password_hash: hash,
        },
        {
          tenant_id: tenant.id,
          email: `admin@${domain}`,
          name: 'Admin User',
          role: 'admin',
          password_hash: hash,
        },
      ],
    });

    const underscoreEmail = `budi_santoso@${domain}`;
    const underscoreCheckout = await checkout(await quiz(), underscoreEmail);
    expect(underscoreCheckout.statusCode, underscoreCheckout.body).toBe(200);
    const paid = await request('POST', '/v1/payments/dev-mock/simulate', {
      order_id: underscoreCheckout.json().order_id,
      outcome: 'paid',
    });
    expect(paid.statusCode, paid.body).toBe(200);
    expect(await users(underscoreEmail)).toBe(1);
    expect(await users(`budi.santoso@${domain}`)).toBe(1);

    for (const probe of [`_____@${domain}`, `a____@${domain}`]) {
      const res = await checkout(await quiz(), probe);
      expect(res.statusCode, res.body).toBe(200);
    }
  });
});
