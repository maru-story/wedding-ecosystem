import { ErrorCode } from '@wedding/shared';
import jwt from 'jsonwebtoken';
import { auth } from '../../plugins/auth';
import Fastify from 'fastify';
import { studioRoutes } from './studio';
import { DevMockPaymentAdapter, resolveGateway, receipt } from './gateway';
import type { Order } from '@wedding/db';

import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('blocks DevMock at boot and runtime in production', async () => {
  vi.stubEnv('PAYMENT_ADAPTER', 'dev_mock');
  vi.stubEnv('NODE_ENV', 'development');
  const mock = new DevMockPaymentAdapter();
  vi.stubEnv('NODE_ENV', 'production');
  expect(() => resolveGateway()).toThrow();
  expect(() => new DevMockPaymentAdapter()).toThrow();
  expect(() => mock.createCheckout({ order_id: randomUUID(), amount_due: 99000 })).toThrow();
  expect(() => mock.verifyCallback({ order_id: randomUUID(), outcome: 'paid' })).toThrow();
});

const simulate = '/v1/payments/dev-mock/simulate';
const base = '/v1/studio/quiz-sessions';
const id = randomUUID(),
  secret = randomUUID();

beforeEach(() => {
  vi.stubEnv('PAYMENT_ADAPTER', 'dev_mock');
  vi.stubEnv('DATABASE_URL', 'postgresql://localhost:1/studio_test');
});

async function server() {
  const { prisma: db, TENANT_ISOLATION_FIXTURES: F } = await import('@wedding/db');
  const app = Fastify();
  app.register(auth, { jwtSecret: secret, prisma: db });
  app.register(studioRoutes, { db, secret });
  vi.spyOn(db, '$transaction').mockImplementation(async (fn) => fn(db));
  vi.spyOn(db, '$queryRaw').mockResolvedValue([]);
  const tokens = F.coupleA.designTokens;
  const quiz = {
    id,
    created_at: new Date(),
    updated_at: new Date(),
    converted_at: null,
    expires_at: new Date(Date.now() + 100000),
    status: 'draft' as const,
    tenant_id: null,
    event_id: null,
    market_code: 'ID',
    locale: 'id',
    schema_version: '1.0.0',
    design_tokens: tokens,
    art_direction: null,
    visual_pacing: null,
    event_format: null,
    tagline: null,
    couple_song_hint: null,
    draft_photo_key: null,
  };
  const find = vi.spyOn(db.quizSession, 'findUnique').mockResolvedValue(quiz);
  return { app, db, quiz, find, tokens };
}

it('omits simulator in production and guards an already registered handler', async () => {
  const { app } = await server();
  await app.ready();
  vi.stubEnv('NODE_ENV', 'production');
  expect((await app.inject({ method: 'POST', url: simulate })).statusCode).toBe(403);
  vi.stubEnv('PAYMENT_ADAPTER', undefined);
  const prod = await server();
  expect((await prod.app.inject({ method: 'POST', url: simulate })).statusCode).toBe(404);
});

it('creates and patches drafts and validates the version and motion', async () => {
  const { app, db, quiz, tokens } = await server();
  const create = vi.spyOn(db.quizSession, 'create').mockResolvedValue(quiz);
  vi.spyOn(db.quizSession, 'update').mockResolvedValue({ ...quiz, tagline: 'Together' });
  const post = (design_tokens: object) =>
    app.inject({ method: 'POST', url: base, payload: { design_tokens } });
  expect((await post({ ...tokens, schema_version: '2' })).statusCode).toBe(400);
  expect((await post({ ...tokens, motion: { ...tokens.motion, duration_ms: 0 } })).statusCode).toBe(
    400
  );
  expect((await post(tokens)).statusCode).toBe(201);
  expect(create).toHaveBeenCalledTimes(1);
  expect((await app.inject(base + '/' + id)).json()).not.toHaveProperty('tenant_id');
  expect(
    (
      await app.inject({ method: 'PATCH', url: base + '/' + id, payload: { tagline: 'Together' } })
    ).json().tagline
  ).toBe('Together');
});

it.each(['converted', 'expired', 'timeout', 'missing'] as const)(
  'rejects %s sessions',
  async (state) => {
    const { app, quiz, find } = await server();
    find.mockResolvedValue(
      state === 'missing'
        ? null
        : state === 'timeout'
          ? { ...quiz, expires_at: new Date(0) }
          : { ...quiz, status: state }
    );
    const url = base + '/' + id;
    const code = state === 'missing' ? 404 : state === 'converted' ? 409 : 410;
    expect(
      (await app.inject({ method: 'PATCH', url, payload: { tagline: 'New' } })).statusCode
    ).toBe(code);
    expect((await app.inject(url)).statusCode).toBe(state === 'converted' ? 200 : code);
    for (const [path, payload] of photoRequests) {
      const response = await app.inject({ method: 'POST', url: url + path, payload });
      expect(response.statusCode).toBe(code);
      expect(response.headers['cache-control']).toBe('no-store');
    }
  }
);

it.each([
  ['lite', 99000],
  ['editorial', 229000],
  ['signature', 349000],
] as const)('prices %s server-side and replays once', async (tier, amount) => {
  const { app, db } = await server();
  const find = vi.spyOn(db.order, 'findFirst').mockResolvedValue(null);
  vi.spyOn(db.order, 'updateMany').mockResolvedValue({ count: 0 });
  vi.spyOn(db.order, 'findUnique').mockResolvedValue(null);
  const saved = vi.spyOn(db.order, 'findUniqueOrThrow');
  const create = vi.spyOn(db.order, 'createMany').mockResolvedValue({ count: 1 });
  const input = {
    quiz_session_id: id,
    tier,
    customer_email: 'buyer@example.org',
    couple_name: 'A & B',
  };
  const order: Order = {
    idempotency_key: id,
    id,
    created_at: new Date(),
    updated_at: new Date(),
    currency: 'IDR',
    status: 'pending',
    payment_gateway: 'dev_mock',
    order_type: 'new_purchase',
    tier,
    amount_due: amount,
    market_code: 'ID',
    locale: 'id',
    tenant_id: null,
    event_id: null,
    paid_at: null,
    payment_method: null,
    raw_webhook_payload: null,
    gateway_invoice_id: createHash('sha256')
      .update(JSON.stringify([id, input]))
      .digest('hex'),
    quiz_session_id: id,
  };
  saved.mockResolvedValue(order);

  const post = (key: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/studio/checkout',
      headers: { 'idempotency-key': key },
      payload: { ...input, amount_due: 1 },
    });
  expect((await post('')).statusCode).toBe(400);
  const result = (await post(id)).json();
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ data: [expect.objectContaining({ amount_due: amount })] })
  );
  expect(result.amount_due).toBe(amount);
  find.mockResolvedValue({ ...order, status: 'paid' });
  vi.spyOn(db.order, 'findUnique').mockResolvedValue({ ...order, status: 'paid' });
  expect((await post(id)).json()).toEqual(result);
  expect(create).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 2; i++)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: simulate,
          payload: { order_id: id, outcome: 'paid' },
        })
      ).statusCode
    ).toBe(200);
});

it('rejects missing, forged, expired and cross-order receipts before querying', async () => {
  const { app, db } = await server();
  const find = vi.spyOn(db.order, 'findUnique').mockResolvedValue(null);
  const url = '/v1/studio/orders/' + id + '/status';
  const valid = receipt(secret, id, Date.now() + 50000);
  for (const token of [
    '',
    valid + 'x',
    receipt(secret, id, Date.now() - 1),
    receipt(secret, randomUUID(), Date.now() + 50000),
  ]) {
    expect(
      (await app.inject({ url, headers: { authorization: 'Bearer ' + token } })).statusCode
    ).toBe(401);
  }
  expect(find).not.toHaveBeenCalled();
  expect(
    (await app.inject({ url, headers: { authorization: 'Bearer ' + valid } })).statusCode
  ).toBe(404);
});

it('keeps storage errors private and preserves malformed JSON errors', async () => {
  const { app, find } = await server();
  find.mockRejectedValueOnce(new Error('private database details'));
  const result = await app.inject(base + '/' + id);
  expect(result.statusCode).toBe(500);
  expect(result.body).not.toContain('private database details');
  const malformed = await app.inject({
    method: 'POST',
    url: base,
    headers: { 'content-type': 'application/json' },
    payload: '{',
  });
  expect(malformed.statusCode).toBe(400);
});

it('requires a complete design before checkout', async () => {
  const { app, db, quiz, find } = await server();
  vi.spyOn(db.order, 'findUnique').mockResolvedValue(null);
  vi.spyOn(db.order, 'findFirst').mockResolvedValue(null);
  find.mockResolvedValue({ ...quiz, design_tokens: null });
  const result = await app.inject({
    method: 'POST',
    url: '/v1/studio/checkout',
    headers: { 'idempotency-key': id },
    payload: {
      quiz_session_id: id,
      tier: 'lite',
      customer_email: 'buyer@example.org',
      couple_name: 'A & B',
    },
  });
  expect(result.statusCode).toBe(400);
});

it('enforces normalized global email uniqueness at checkout and paid provisioning', async () => {
  const { app, db } = await server();
  const payload = {
    quiz_session_id: id,
    tier: 'lite',
    customer_email: '  Buyer_One@Example.ORG ',
    couple_name: 'A & B',
  };
  const findOrder = vi.spyOn(db.order, 'findUnique').mockResolvedValue(null);
  vi.spyOn(db.order, 'updateMany').mockResolvedValue({ count: 0 });
  vi.spyOn(db.order, 'findFirst').mockResolvedValue(null);
  const createOrder = vi.spyOn(db.order, 'createMany').mockResolvedValue({ count: 1 });
  const findUser = vi.spyOn(db.user, 'findFirst');
  const queryRaw = vi.spyOn(db, '$queryRaw');

  queryRaw
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ '?column?': 1 }]);
  const dupUser = await app.inject({
    method: 'POST',
    url: '/v1/studio/checkout',
    headers: { 'idempotency-key': randomUUID() },
    payload,
  });
  expect(dupUser.statusCode).toBe(409);
  expect(dupUser.json().error.code).toBe('EMAIL_ALREADY_REGISTERED');
  expect(findUser).not.toHaveBeenCalled();
  expect(queryRaw).toHaveBeenNthCalledWith(
    4,
    expect.arrayContaining([expect.stringContaining('lower(trim(email)) =')]),
    'buyer_one@example.org',
    'buyer_one@example.org'
  );
  expect(createOrder).not.toHaveBeenCalled();

  queryRaw.mockReset().mockResolvedValue([]);
  queryRaw
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ '?column?': 1 }]);
  const dupPending = await app.inject({
    method: 'POST',
    url: '/v1/studio/checkout',
    headers: { 'idempotency-key': randomUUID() },
    payload,
  });
  expect(dupPending.statusCode).toBe(409);
  expect(dupPending.json().error.code).toBe('EMAIL_ALREADY_REGISTERED');
  expect(createOrder).not.toHaveBeenCalled();

  queryRaw.mockReset().mockResolvedValue([]);
  queryRaw
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ '?column?': 1 }]);
  findOrder.mockResolvedValueOnce({
    idempotency_key: id,
    id,
    created_at: new Date(),
    updated_at: new Date(),
    currency: 'IDR',
    status: 'pending',
    payment_gateway: 'dev_mock',
    order_type: 'new_purchase',
    tier: 'lite',
    amount_due: 99000,
    market_code: 'ID',
    locale: 'id',
    tenant_id: null,
    event_id: null,
    paid_at: null,
    payment_method: null,
    raw_webhook_payload: payload,
    gateway_invoice_id: 'fp',
    quiz_session_id: id,
  });
  vi.spyOn(db.tenant, 'create').mockResolvedValue({ id: randomUUID() } as never);
  const createUser = vi.spyOn(db.user, 'create');
  const paidRace = await app.inject({
    method: 'POST',
    url: simulate,
    payload: { order_id: id, outcome: 'paid' },
  });
  expect(paidRace.statusCode).toBe(409);
  expect(paidRace.json().error.code).toBe('EMAIL_ALREADY_REGISTERED');
  expect(createUser).not.toHaveBeenCalled();
});

it('set password validates JSON and treats unknown credentials as gone', async () => {
  const { app } = await server();
  const url = '/v1/auth/set-password';
  const post = (payload: object) => app.inject({ method: 'POST', url, payload });
  for (const payload of [
    {},
    { token: '', password: randomUUID() },
    { token: id, password: 'short' },
  ])
    expect((await post(payload)).statusCode).toBe(400);
  const gone = await post({ token: id, password: randomUUID() });
  expect(gone.statusCode).toBe(410);
  expect(gone.json().error.code).toBe('TOKEN_EXPIRED_OR_USED');
  expect(gone.body).not.toContain(id);
});

it('upgrade routes reject missing JWT, missing key and untrusted prices', async () => {
  const { app } = await server();
  const url = '/v1/couple/events/' + id + '/upgrade';
  const payload = { target_tier: 'signature' };
  expect((await app.inject(url + '-quote?target_tier=signature')).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
  const authorization =
    'Bearer ' + jwt.sign({ sub: randomUUID(), tenant_id: id, role: 'client' }, secret);
  expect(
    (await app.inject({ method: 'POST', url, payload, headers: { authorization } })).statusCode
  ).toBe(400);
  const headers = { authorization, 'idempotency-key': id };
  expect(
    (await app.inject({ method: 'POST', url, payload: { ...payload, amount_due: 1 }, headers }))
      .statusCode
  ).toBe(400);
  expect((await app.inject({ url: url + '-quote?target_tier=other', headers })).statusCode).toBe(
    400
  );
});

it('checks upgrade ownership even when payments are disabled', async () => {
  vi.stubEnv('PAYMENT_ADAPTER', undefined);
  const { app, db } = await server();
  vi.spyOn(db.user, 'findFirst').mockResolvedValue(null);
  const authorization =
    'Bearer ' + jwt.sign({ sub: randomUUID(), tenant_id: id, role: 'client' }, secret);
  const result = await app.inject({
    method: 'POST',
    url: '/v1/couple/events/' + id + '/upgrade',
    headers: { authorization, 'idempotency-key': randomUUID() },
    payload: { target_tier: 'signature' },
  });
  expect(result.statusCode).toBe(403);
});

it('floors the upgrade quote at zero for overfunded events', async () => {
  const { db } = await server();
  const { upgradeQuote } = await import('./orders');
  vi.spyOn(db, '$queryRaw').mockResolvedValue([{ tier: 'lite' }]);
  const aggregate = vi
    .spyOn(db.order, 'aggregate')
    .mockResolvedValue({ _sum: { amount_due: 400000 } });
  const tenant_id = randomUUID();
  expect(await upgradeQuote(db, tenant_id, id, 'signature')).toMatchObject({
    total_paid: 400000,
    amount_due: 0,
  });
  expect(aggregate).toHaveBeenCalledWith({
    where: { tenant_id, event_id: id, status: 'paid' },
    _sum: { amount_due: true },
  });
});

it('couple CMS and design routes require JWT and reject malformed or tampered payloads', async () => {
  const { app, db, tokens } = await server();
  const baseEvent = '/v1/couple/events/' + id;
  expect((await app.inject(baseEvent + '/sections')).statusCode).toBe(401);
  expect(
    (await app.inject({ method: 'PATCH', url: baseEvent + '/sections/reorder', payload: {} }))
      .statusCode
  ).toBe(401);
  expect(
    (await app.inject({ method: 'PATCH', url: baseEvent + '/sections/' + id, payload: {} }))
      .statusCode
  ).toBe(401);
  expect((await app.inject(baseEvent + '/design')).statusCode).toBe(401);
  expect(
    (await app.inject({ method: 'PATCH', url: baseEvent + '/design', payload: { tokens } }))
      .statusCode
  ).toBe(401);

  const authorization =
    'Bearer ' + jwt.sign({ sub: randomUUID(), tenant_id: id, role: 'client' }, secret);
  const headers = { authorization };
  const dupId = randomUUID();
  expect(
    (
      await app.inject({
        method: 'PATCH',
        url: baseEvent + '/sections/reorder',
        headers,
        payload: { section_ids: [dupId, dupId] },
      })
    ).statusCode
  ).toBe(400);
  expect(
    (
      await app.inject({
        method: 'PATCH',
        url: baseEvent + '/sections/' + id,
        headers,
        payload: {},
      })
    ).statusCode
  ).toBe(400);

  vi.spyOn(db.user, 'findFirst').mockResolvedValue({ id: randomUUID() } as never);
  vi.spyOn(db, '$queryRaw').mockResolvedValue([{ owned: true }]);
  const updateDesignSpy = vi.spyOn(db.invitationDesign, 'updateMany');
  const updateConfigSpy = vi.spyOn(db.eventConfig, 'updateMany');

  for (const tamper of [
    { tokens, watermark_enabled: false },
    { tokens, tier: 'signature' },
    { tokens, active_until: '2099-01-01T00:00:00.000Z' },
    { tokens, max_guests: 9999 },
    { tokens, config: { watermark_enabled: false } },
  ]) {
    const res = await app.inject({
      method: 'PATCH',
      url: baseEvent + '/design',
      headers,
      payload: tamper,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('READ_ONLY_ENTITLEMENT');
  }

  for (const invalid of [
    { tokens: { ...tokens, watermark_enabled: false } },
    { tokens: { ...tokens, schema_version: '2.0.0' } },
    { tokens: { ...tokens, sections_order: ['cover', 'cover'] } },
    { tokens: { ...tokens, sections_order: ['cover', 'music'] } },
    {
      tokens: {
        ...tokens,
        typography: {
          ...tokens.typography,
          heading_family:
            'Playfair Display; } body { background-image: url(https://evil.example/leak); } /*',
        },
      },
    },
    {
      tokens: {
        ...tokens,
        typography: {
          ...tokens.typography,
          body_family: 'Inter; } .watermark { display: none !important; } /*',
        },
      },
    },
    {
      tokens: {
        ...tokens,
        typography: { ...tokens.typography, preset_id: 'serif; }' },
      },
    },
    {
      tokens: {
        ...tokens,
        motion: {
          ...tokens.motion,
          easing: 'ease; } .watermark { opacity: 0 !important; } /*',
        },
      },
    },
    {
      tokens: {
        ...tokens,
        palette: {
          ...tokens.palette,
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
      },
    },
    {
      tokens: {
        ...tokens,
        palette: { ...tokens.palette, background: '#GGGGGG' },
      },
    },
    {
      tokens: {
        ...tokens,
        palette: { ...tokens.palette, text_primary: 'rgb(0,0,0)' },
      },
    },
  ]) {
    const res = await app.inject({
      method: 'PATCH',
      url: baseEvent + '/design',
      headers,
      payload: invalid,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VAL_4001');
  }

  vi.spyOn(db.invitationDesign, 'findFirst').mockResolvedValueOnce({ id: randomUUID() } as never);
  vi.spyOn(db.eventConfig, 'findUnique').mockResolvedValueOnce({ theme_config: {} } as never);
  vi.spyOn(db.invitationSection, 'findMany').mockResolvedValueOnce([
    { section_type: 'cover' },
    { section_type: 'bride_groom' },
    { section_type: 'story' },
    { section_type: 'akad_resepsi' },
    { section_type: 'gallery' },
    { section_type: 'rsvp' },
    { section_type: 'closing' },
  ] as never);
  const mismatch = await app.inject({
    method: 'PATCH',
    url: baseEvent + '/design',
    headers,
    payload: { tokens: { ...tokens, sections_order: ['cover', 'gift', 'messages'] } },
  });
  expect(mismatch.statusCode).toBe(400);
  expect(mismatch.json().error.code).toBe('VAL_4001');
  expect(updateDesignSpy).not.toHaveBeenCalled();
  expect(updateConfigSpy).not.toHaveBeenCalled();
});

it('authenticate blocks couple tenants and allows agency and null tenants', async () => {
  const { db } = await server();
  const findTenant = vi.spyOn(db.tenant, 'findUnique');
  const guarded = Fastify();
  await guarded.register(auth, { jwtSecret: secret, prisma: db });
  guarded.post('/agency-only', { onRequest: guarded.authenticate }, async () => ({ ok: true }));
  const authorization =
    'Bearer ' + jwt.sign({ sub: randomUUID(), tenant_id: id, role: 'client' }, secret);

  findTenant.mockResolvedValueOnce({ kind: 'couple' } as never);
  const blocked = await guarded.inject({
    method: 'POST',
    url: '/agency-only',
    headers: { authorization },
  });
  expect(blocked.statusCode).toBe(403);
  expect(blocked.json().error.code).toBe('AUTHZ_3001');

  for (const kind of ['agency', null] as const) {
    findTenant.mockResolvedValueOnce({ kind } as never);
    const allowed = await guarded.inject({
      method: 'POST',
      url: '/agency-only',
      headers: { authorization },
    });
    expect(allowed.statusCode).toBe(200);
  }
  await guarded.close();
});

const upload = { content_type: 'image/png', byte_size: 1 };
const sample = { sample_photo_id: 'L29XFVmRAKc' };
const photoRequests = [
  ['/photo-upload-url', upload],
  ['/extract-palette', sample],
] as const;
const photoPath = base + '/' + id;

it.each([0, -1, 1.5, '1', 2097153, null])('rejects invalid byte_size %s', async (byte_size) => {
  const { app } = await server();
  const response = await app.inject({
    method: 'POST',
    url: photoPath + '/photo-upload-url',
    payload: { ...upload, byte_size },
  });
  expect(response.statusCode).toBe(400);
});

it('rejects unknown fields, external sources, traversal and foreign draft keys', async () => {
  const { app } = await server();
  const key = 'drafts/' + id + '/' + randomUUID() + '.webp';
  const post = (suffix: string, payload: object) =>
    app.inject({ method: 'POST', url: photoPath + suffix, payload });
  for (const payload of [
    { ...upload, name: 'x' },
    { ...upload, content_type: 'image/svg+xml' },
  ])
    expect((await post('/photo-upload-url', payload)).statusCode).toBe(400);
  for (const payload of [
    {},
    { ...sample, draft_photo_key: key },
    { ...sample, url: 'https://example.org' },
    { sample_photo_id: 'http://169.254.169.254/' },
    { sample_photo_id: '__proto__' },
    ...[
      key.replace(id, randomUUID()),
      key + '?x',
      key + '\n',
      key.replace(id, id + '/..'),
      key.replace(id, id + '%2f..'),
      key.replace('.webp', '.jpg'),
      'file:///tmp/image',
    ].map((draft_photo_key) => ({ draft_photo_key })),
  ])
    expect((await post('/extract-palette', payload)).statusCode).toBe(400);
});

it.each([
  ['L29XFVmRAKc', '#0e0d0d', '#191716', '#cdccc9', '#a4a2a0', '#332e2b', '#979794'],
  ['mLIurLmSRAY', '#faf8f7', '#f3efeb', '#664a32', '#766b5f', '#d2bea6', '#806956'],
  ['SiniLJkXhMc', '#0d0d0c', '#161614', '#cbcac8', '#a2a3a0', '#272921', '#969594'],
  ['IfjHaIoAoqE', '#f7f7f6', '#edeceb', '#3e3427', '#6c6a65', '#bebdb8', '#726a61'],
])(
  'returns the offline MAR-21 sample palette for %s with derived text_muted separate from accent',
  async (sample_photo_id, background, surface, text_primary, accent, primary, text_muted) => {
    const { app } = await server();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network'));
    const response = await app.inject({
      method: 'POST',
      url: photoPath + '/extract-palette',
      payload: { sample_photo_id },
    });
    expect(response.statusCode).toBe(200);
    const palette = response.json().palette;
    expect(palette).toMatchObject({
      source: 'sample_photo',
      background,
      surface,
      text_primary,
      accent,
      primary,
      text_muted,
    });
    expect(palette.text_muted).not.toBe(palette.accent);
    expect(fetchSpy).not.toHaveBeenCalled();
  }
);

it('returns 429 when IP rate limit is exceeded on draft photo routes', async () => {
  const { rateLimiter } = await import('../../plugins');
  const redisModule = await import('../../config/redis/redis');
  const exec = vi.fn().mockResolvedValue([
    [null, 2],
    [null, 45],
  ]);
  vi.spyOn(redisModule, 'getCacheClient').mockReturnValue({
    multi: () => ({ incr: () => ({ ttl: () => ({ exec }) }) }),
    expire: vi.fn(),
  } as never);
  const { db } = await server();
  const limited = Fastify();
  await limited.register(rateLimiter, {
    categories: { general: { maxRequests: 1, windowSeconds: 60 } },
  });
  await limited.register(studioRoutes, { db, secret });
  for (const [suffix, payload] of photoRequests) {
    const res = await limited.inject({ method: 'POST', url: photoPath + suffix, payload });
    expect(res.statusCode).toBe(429);
    expect(res.headers['cache-control']).toBe('no-store');
  }
  await limited.close();
});

it.each([
  'BOhDR9n4u2s',
  'Ygbd3Jkj5BE',
  'rQSauuUzx0w',
  'l29XFVmRAKc',
  'MLIurLmSRAY',
  'siniLJkXhMc',
  'ifjHaIoAoqE',
  ' L29XFVmRAKc',
  'mLIurLmSRAY ',
  'unknown',
  'preset',
  'https://unsplash.com/photos/IfjHaIoAoqE',
  'https://example.org/image.webp',
])('rejects non-contract sample %s before session or network access', async (sample_photo_id) => {
  const { app, find } = await server();
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network'));
  const response = await app.inject({
    method: 'POST',
    url: photoPath + '/extract-palette',
    payload: { sample_photo_id },
  });
  expect(response.statusCode).toBe(400);
  expect(find).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('rejects fallback preset requests and client-supplied source overrides', async () => {
  const { app } = await server();
  for (const payload of [
    { preset_id: 'editorial' },
    { source: 'preset' },
    { ...sample, source: 'preset' },
    { sample_photo_id: null },
  ]) {
    const res = await app.inject({ method: 'POST', url: photoPath + '/extract-palette', payload });
    expect(res.statusCode).toBe(400);
  }
});

it('rejects malformed design hex', async () => {
  const { app, tokens } = await server();
  const response = await app.inject({
    method: 'PATCH',
    url: photoPath,
    payload: {
      design_tokens: { ...tokens, palette: { ...tokens.palette, accent: '#gggggg' } },
    },
  });
  expect(response.statusCode).toBe(400);
});

it('blocks local_mock on boot, direct construction and all runtime access in production', async () => {
  const { LocalDraftStorage } = await import('./draft-storage');
  vi.stubEnv('DRAFT_STORAGE_ADAPTER', 'local_mock');
  vi.stubEnv('PAYMENT_ADAPTER', undefined);
  const mock = new LocalDraftStorage();
  const { app } = await server();
  await app.ready();
  const signed = await app.inject({
    method: 'POST',
    url: photoPath + '/photo-upload-url',
    payload: upload,
  });
  vi.stubEnv('NODE_ENV', 'production');
  expect(() => new LocalDraftStorage()).toThrow('local_mock');
  await expect((await server()).app.ready()).rejects.toThrow('local_mock');
  await expect(mock.get('key')).rejects.toThrow('local_mock');
  await expect(mock.sign('key', upload)).rejects.toThrow('local_mock');
  const put = await app.inject({
    method: 'PUT',
    url: signed.json().upload_url,
    headers: { 'content-type': 'image/png' },
    payload: Buffer.alloc(1),
  });
  expect(put.statusCode).toBe(500);
  expect(put.body).not.toContain('local_mock');
});

it('issues bounded local PUTs and expires the upload capability after 300s', async () => {
  vi.stubEnv('DRAFT_STORAGE_ADAPTER', 'local_mock');
  const { app } = await server();
  const signed = await app.inject({
    method: 'POST',
    url: photoPath + '/photo-upload-url',
    payload: upload,
  });
  expect(signed.statusCode).toBe(200);
  const put = (size: number, type = upload.content_type) =>
    app.inject({
      method: 'PUT',
      url: signed.json().upload_url,
      headers: { 'content-type': type },
      payload: Buffer.alloc(size),
    });
  expect((await put(2)).statusCode).toBe(400);
  expect((await put(1, 'image/jpeg')).statusCode).toBe(400);
  expect((await put(2097153)).statusCode).toBe(413);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300000);
  expect((await put(1)).statusCode).toBe(403);
});

it('signs R2 type and exact size offline, with a five minute lifetime', async () => {
  vi.stubEnv('DRAFT_STORAGE_ADAPTER', 'r2');
  vi.stubEnv('R2_ACCOUNT_ID', 'offline');
  vi.stubEnv('R2_BUCKET_NAME', 'private-drafts');
  vi.stubEnv('R2_ACCESS_KEY_ID', randomUUID());
  vi.stubEnv('R2_SECRET_ACCESS_KEY', randomUUID());
  const { app } = await server();
  const result = await app.inject({
    method: 'POST',
    url: photoPath + '/photo-upload-url',
    payload: { ...upload, byte_size: 2097152 },
  });
  expect(result.statusCode).toBe(200);
  const url = new URL(result.json().upload_url);
  expect(url.host).toContain('offline.r2.cloudflarestorage.com');
  expect(url.pathname).toContain(result.json().draft_photo_key);
  expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
  expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain('content-length;content-type');
  expect(url.searchParams.has('x-amz-checksum-crc32')).toBe(false);
});

it('bounds R2 streams and keeps object read failures private', async () => {
  const { Readable } = await import('node:stream');
  const { S3Client } = await import('@aws-sdk/client-s3');
  const { default: sharp } = await import('sharp');
  const bytes = await sharp({ create: { width: 2, height: 1, channels: 3, background: 'black' } })
    .png()
    .toBuffer();
  vi.stubEnv('DRAFT_STORAGE_ADAPTER', 'r2');
  vi.stubEnv('R2_ACCOUNT_ID', 'offline');
  vi.stubEnv('R2_BUCKET_NAME', 'private-drafts');
  vi.stubEnv('R2_ACCESS_KEY_ID', randomUUID());
  vi.stubEnv('R2_SECRET_ACCESS_KEY', randomUUID());
  const { app } = await server();
  const key = 'drafts/' + id + '/' + randomUUID() + '.webp';
  const send = vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(new Error('private details'));
  const get = () =>
    app.inject({
      method: 'POST',
      url: photoPath + '/extract-palette',
      payload: { draft_photo_key: key },
    });
  const missing = Object.assign(new Error('private details'), { name: 'NoSuchKey' });
  send.mockRejectedValueOnce(missing);
  expect((await get()).statusCode).toBe(404);
  for (const size of [0, 2097153, bytes.length - 1, bytes.length + 1, bytes.length]) {
    const Body = Readable.from([bytes.subarray(0, 5), bytes.subarray(5)]);
    send.mockResolvedValueOnce({ Body, ContentType: 'image/png', ContentLength: size });
    const res = await get();
    expect(res.statusCode).toBe(size === bytes.length ? 200 : 422);
    expect(Body.destroyed).toBe(true);
  }
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ Key: key, Range: 'bytes=0-2097152' }),
    }),
    expect.anything()
  );
  const failed = await get();
  expect(failed.statusCode).toBe(422);
  expect(failed.body).not.toContain('private details');
});

it('keeps uploads disabled without an adapter and rejects incomplete R2 configuration', async () => {
  vi.stubEnv('DRAFT_STORAGE_ADAPTER', undefined);
  const { app } = await server();
  expect(
    (await app.inject({ method: 'POST', url: photoPath + '/photo-upload-url', payload: upload }))
      .statusCode
  ).toBe(503);
  vi.stubEnv('DRAFT_STORAGE_ADAPTER', 'r2');
  vi.stubEnv('R2_ACCOUNT_ID', undefined);
  await expect((await server()).app.ready()).rejects.toThrow('configuration incomplete');
});

const generateBody = {
  art_direction: 'editorial_magazine',
  visual_pacing: 'quiet_timeless',
  event_format: 'intimate_modern',
  locale: 'id',
  palette_source: 'preset',
};

it('validates the source and choices before touching the draft or quota', async () => {
  const { app, find } = await server();
  const draft_photo_key = 'drafts/' + id + '/' + randomUUID() + '.webp';
  const sample_photo_id = 'L29XFVmRAKc';
  for (const fields of [
    { art_direction: 'cinema' },
    { visual_pacing: 'fast' },
    { event_format: 'other' },
    { locale: 'fr' },
    { locale: undefined },
    { tagline: 'a'.repeat(121) },
    { tagline: 'invalid\0text' },
    { couple_song_hint: '\ud800' },
    { couple_song_hint: 'a'.repeat(121) },
    { tagline: null },
    { palette_source: 'url' },
    { sample_photo_id },
    { draft_photo_key },
    { palette: {} },
    { photo_url: 'https://example.org' },
    { palette_source: 'pca_photo' },
    { palette_source: 'sample_photo' },
    { palette_source: 'pca_photo', sample_photo_id, draft_photo_key },
    { palette_source: 'sample_photo', sample_photo_id, draft_photo_key },
    { palette_source: 'sample_photo', sample_photo_id: 'l29xfvmrakc' },
    { palette_source: 'pca_photo', draft_photo_key: 'https://example.org/a.webp' },
    { palette_source: 'pca_photo', draft_photo_key: draft_photo_key.replace(id, randomUUID()) },
  ]) {
    const res = await app.inject({
      method: 'POST',
      url: base + '/' + id + '/generate',
      payload: { ...generateBody, ...fields },
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json().error.code).toBe(ErrorCode.VALIDATION_FAILED);
  }
  expect(find).not.toHaveBeenCalled();
});

it('blocks deterministic AI in production at boot, construction and invocation', async () => {
  const { DeterministicMock, resolveAiDirector } = await import('./ai-director-adapter');
  vi.stubEnv('AI_DIRECTOR_PROVIDER', 'deterministic_mock');
  vi.stubEnv('PAYMENT_ADAPTER', undefined);
  const mock = new DeterministicMock();
  const { tokens } = await server();
  vi.stubEnv('NODE_ENV', 'production');
  expect(() => new DeterministicMock()).toThrow(/deterministic_mock/);
  expect(() => resolveAiDirector()).toThrow(/deterministic_mock/);
  await expect((await server()).app.ready()).rejects.toThrow(/deterministic_mock/);
  await expect(mock.generate(tokens)).rejects.toThrow(/deterministic_mock/);
});

it('does not schedule a provider without configuration', async () => {
  const { resolveAiDirector } = await import('./ai-director-adapter');
  vi.stubEnv('AI_DIRECTOR_PROVIDER', undefined);
  expect(resolveAiDirector()).toBeUndefined();
  vi.stubEnv('AI_DIRECTOR_PROVIDER', 'llm');
  vi.stubEnv('AI_DIRECTOR_API_KEY', ' ');
  expect(resolveAiDirector()).toBeUndefined();
});

it('fails closed on unavailable Redis before requesting tokens', async () => {
  const redis = await import('../../config/redis/redis');
  vi.spyOn(redis, 'getCacheClient').mockReturnValue(null);
  vi.stubEnv('AI_DIRECTOR_PROVIDER', 'llm');
  vi.stubEnv('AI_DIRECTOR_API_KEY', randomUUID());
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected'));
  const { app } = await server();
  const res = await app.inject({
    method: 'POST',
    url: base + '/' + id + '/generate',
    payload: generateBody,
  });
  expect(res.statusCode).toBe(503);
  expect(fetch).not.toHaveBeenCalled();
});
