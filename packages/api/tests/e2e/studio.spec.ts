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
