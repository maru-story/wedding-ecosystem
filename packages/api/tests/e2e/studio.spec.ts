import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
test('public studio quiz and receipt boundary', async ({ request }) => {
  const path = '/v1/studio/quiz-sessions';
  const res = await request.post(path, { data: { tagline: 'Selamanya' } });
  expect(res.status()).toBe(201);
  expect(res.headers()['x-ratelimit-limit']).toBeDefined();
  const { id } = await res.json();
  expect((await request.patch(path + '/' + id, { data: { tagline: 'Bersama' } })).status()).toBe(
    200
  );
  expect(await (await request.get(path + '/' + id)).json()).toMatchObject({ tagline: 'Bersama' });
  expect((await request.get('/v1/studio/orders/' + randomUUID() + '/status')).status()).toBe(401);
});

test('setup is single-use and upgrades require a couple JWT', async ({ request }) => {
  const url = '/v1/auth/set-password';
  const token = randomUUID();
  const data = { token, password: randomUUID() };
  expect((await request.post(url, { data: { ...data, password: 'short' } })).status()).toBe(400);
  const unknown = await request.post(url, { data });
  expect(unknown.status()).toBe(410);
  expect(unknown.headers()['cache-control']).toContain('no-store');
  expect((await unknown.json()).error.code).toBe('TOKEN_EXPIRED_OR_USED');
  const upgrade = '/v1/couple/events/' + randomUUID() + '/upgrade';
  expect((await request.get(upgrade + '-quote?target_tier=signature')).status()).toBe(401);
  expect((await request.post(upgrade, { data: { target_tier: 'signature' } })).status()).toBe(401);
  const coupleBase = '/v1/couple/events/' + randomUUID();
  expect((await request.get(coupleBase + '/sections')).status()).toBe(401);
  expect((await request.patch(coupleBase + '/sections/reorder', { data: {} })).status()).toBe(401);
  expect((await request.get(coupleBase + '/design')).status()).toBe(401);
});

test('paid Studio owner sets a password, logs in and upgrades Lite', async ({ request }) => {
  test.skip(process.env.PAYMENT_ADAPTER !== 'dev_mock', 'Needs the local DevMock adapter');
  const { TENANT_ISOLATION_FIXTURES } = await import('@wedding/db');
  const email = randomUUID() + '@example.org';
  const password = randomUUID();
  const quiz = await request.post('/v1/studio/quiz-sessions', {
    data: { design_tokens: TENANT_ISOLATION_FIXTURES.coupleA.designTokens },
  });
  expect(quiz.status()).toBe(201);
  const checkout = await request.post('/v1/studio/checkout', {
    headers: { 'idempotency-key': randomUUID() },
    data: {
      quiz_session_id: (await quiz.json()).id,
      customer_email: email,
      couple_name: 'A & B',
      tier: 'lite',
    },
  });
  const { order_id, order_receipt_token } = await checkout.json();
  const pay = (order_id: string) =>
    request.post('/v1/payments/dev-mock/simulate', { data: { order_id, outcome: 'paid' } });
  expect((await pay(order_id)).status()).toBe(200);
  const status = async () =>
    (
      await request.get('/v1/studio/orders/' + order_id + '/status', {
        headers: { 'x-order-receipt-token': order_receipt_token },
      })
    ).json();
  const data = { token: (await status()).set_password_token, password };
  const setup = () => request.post('/v1/auth/set-password', { data });
  const results = await Promise.all([setup(), setup()]);
  expect(results.map((r) => r.status()).sort()).toEqual([200, 410]);
  expect(await status()).not.toHaveProperty('set_password_token');
  const { event_id, access_token } = await results.find((r) => r.status() === 200)!.json();
  expect((await request.post('/auth/login', { data: { email, password } })).status()).toBe(200);
  const headers = { authorization: 'Bearer ' + access_token, 'idempotency-key': randomUUID() };
  const authHeaders = { authorization: 'Bearer ' + access_token };

  expect(
    (
      await request.post('/events', {
        headers: authHeaders,
        data: {
          slug: 'blocked-' + randomUUID(),
          bride_name: 'A',
          groom_name: 'B',
          event_date: '2027-08-10T10:00:00.000Z',
          venue_name: 'Hall',
          venue_address: 'Street 1',
          akad_start: '08:00',
          akad_end: '10:00',
          resepsi_start: '11:00',
          resepsi_end: '14:00',
        },
      })
    ).status()
  ).toBe(403);

  for (const url of ['/scanner/devices/register', '/checkin/go-show']) {
    const blocked = await request.post(url, {
      headers: authHeaders,
      data: { event_id, device_name: 'Gate', name: 'Tamu' },
    });
    expect(blocked.status()).toBe(403);
    expect((await blocked.json()).error.code).toBe('AUTHZ_3001');
  }

  const designUrl = `/v1/couple/events/${event_id}/design`;
  const initial = await request.get(designUrl, { headers: authHeaders });
  expect(initial.status()).toBe(200);
  const { tokens } = (await initial.json()).design;
  tokens.copy.tagline = 'Cerita kami';
  const saved = await request.patch(designUrl, { headers: authHeaders, data: { tokens } });
  expect(saved.status()).toBe(200);
  expect((await saved.json()).design.tokens.sections_order).toHaveLength(7);

  const sectionsRes = await request.get(`/v1/couple/events/${event_id}/sections`, {
    headers: authHeaders,
  });
  expect(sectionsRes.status()).toBe(200);
  const sections = (await sectionsRes.json()).data as Array<{ id: string }>;
  expect(sections).toHaveLength(7);
  const swapped = [
    sections[6].id,
    sections[1].id,
    sections[2].id,
    sections[3].id,
    sections[4].id,
    sections[5].id,
    sections[0].id,
  ];
  const reorderRes = await request.patch(`/v1/couple/events/${event_id}/sections/reorder`, {
    headers: authHeaders,
    data: { section_ids: swapped },
  });
  expect(reorderRes.status()).toBe(200);
  expect((await reorderRes.json()).data.map((s: { id: string }) => s.id)).toEqual(swapped);

  const designRes = await request.get(`/v1/couple/events/${event_id}/design`, {
    headers: authHeaders,
  });
  expect(designRes.status()).toBe(200);
  expect((await designRes.json()).config).toMatchObject({ tier: 'lite', watermark_enabled: true });
  expect(
    (
      await request.patch(`/v1/couple/events/${event_id}/design`, {
        headers: authHeaders,
        data: {
          tokens: TENANT_ISOLATION_FIXTURES.coupleA.designTokens,
          watermark_enabled: false,
        },
      })
    ).status()
  ).toBe(403);

  const path = '/v1/couple/events/' + event_id + '/upgrade';
  expect(
    await (await request.get(path + '-quote?target_tier=signature', { headers })).json()
  ).toMatchObject({ amount_due: 250000 });
  const next = await request.post(path, { headers, data: { target_tier: 'signature' } });
  expect(next.status()).toBe(201);
  expect((await pay((await next.json()).order_id)).status()).toBe(200);
});

test('public draft upload and extraction are IP limited and never cached', async ({ request }) => {
  test.skip(process.env.DRAFT_STORAGE_ADAPTER !== 'local_mock', 'Requires local draft storage');
  const { default: sharp } = await import('sharp');
  const bytes = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } })
    .png()
    .toBuffer();
  const base = '/v1/studio/quiz-sessions';
  const quiz = await request.post(base, { data: {} });
  const path = base + '/' + (await quiz.json()).id;
  const sign = await request.post(path + '/photo-upload-url', {
    data: { content_type: 'image/png', byte_size: bytes.length },
  });
  expect(sign.status()).toBe(200);
  const { upload_url, draft_photo_key } = await sign.json();
  expect(
    (
      await request.put(upload_url, { headers: { 'content-type': 'image/png' }, data: bytes })
    ).status()
  ).toBe(204);
  const res = await request.post(path + '/extract-palette', { data: { draft_photo_key } });
  expect(res.status()).toBe(200);
  expect((await res.json()).palette.source).toBe('pca_photo');
  for (const response of [sign, res]) {
    expect(response.headers()['x-ratelimit-limit']).toBeDefined();
    expect(response.headers()['cache-control']).toBe('no-store');
  }
});

test('MAR-21 uses sample_photo and rejects retired IDs and fallback modes', async ({ request }) => {
  const base = '/v1/studio/quiz-sessions';
  const quiz = await request.post(base, { data: {} });
  expect(quiz.status()).toBe(201);
  const url = base + '/' + (await quiz.json()).id + '/extract-palette';
  const res = await request.post(url, { data: { sample_photo_id: 'L29XFVmRAKc' } });
  expect(res.status()).toBe(200);
  const { palette } = await res.json();
  expect(palette.source).toBe('sample_photo');
  expect(palette.text_muted).not.toBe(palette.accent);
  for (const data of [
    { sample_photo_id: 'BOhDR9n4u2s' },
    { sample_photo_id: 'ifjhaioaoqe' },
    { preset_id: 'editorial' },
  ]) {
    expect((await request.post(url, { data })).status()).toBe(400);
  }
});

test('public Studio generation persists a cacheable design', async ({ request }) => {
  test.skip(process.env.AI_DIRECTOR_PROVIDER !== 'deterministic_mock', 'Requires local AI mock');
  const base = '/v1/studio/quiz-sessions';
  const { id } = await (await request.post(base, { data: {} })).json();
  const path = base + '/' + id;
  const data = {
    art_direction: 'editorial_magazine',
    visual_pacing: 'warm_intimate',
    event_format: 'grand_celebration',
    locale: 'en',
    palette_source: 'preset',
    tagline: randomUUID(),
  };
  for (const cache_hit of [false, true]) {
    const generated = await request.post(path + '/generate', { data });
    expect(generated.status()).toBe(200);
    expect(generated.headers()['cache-control']).toBe('no-store');
    const result = await generated.json();
    expect(result).toMatchObject({
      quiz_session_id: id,
      status: 'generated',
      cache_hit,
      ai_fallback: false,
      remaining_generations: 2,
    });
    expect(await (await request.get(path)).json()).toMatchObject({
      status: 'generated',
      design_tokens: result.design_tokens,
    });
  }
});
