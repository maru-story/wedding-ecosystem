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
});
