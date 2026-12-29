import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@wedding/db';
import { studioRoutes } from './studio';
import { DesignTokensV1Schema } from './design';

// Independent WCAG calculation, without rounding before testing thresholds.
function contrast(first: string, second: string) {
  function luminance(hex: string) {
    const channels = [1, 3, 5].map((i) => Number('0x' + hex.slice(i, i + 2)) / 255);
    const [r, g, b] = channels.map((c) =>
      c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    );
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const a = luminance(first),
    b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe.skipIf(!process.env.DATABASE_URL || process.env.REQUIRE_DB_INTEGRATION !== '1')(
  'draft photo PCA',
  () => {
    const app = Fastify();
    const sessions: string[] = [];
    const base = '/v1/studio/quiz-sessions';
    let db: PrismaClient;
    beforeAll(async () => {
      const { prisma, assertSafeSeedEnvironment } = await import('@wedding/db');
      assertSafeSeedEnvironment({
        databaseUrl: process.env.DATABASE_URL!,
        nodeEnv: process.env.NODE_ENV!,
      });
      db = prisma;
      vi.stubEnv('DRAFT_STORAGE_ADAPTER', 'local_mock');
      app.register(studioRoutes, { db, secret: randomUUID() });
      for (let i = 0; i < 2; i++) {
        const res = await app.inject({ method: 'POST', url: base, payload: {} });
        expect(res.statusCode).toBe(201);
        sessions.push(res.json().id);
      }
    });
    afterAll(async () => {
      await app.close();
      vi.unstubAllEnvs();
      await db.quizSession.deleteMany({ where: { id: { in: sessions } } });
      await db.$disconnect();
    });
    const post = (id: string, action: string, payload: object) =>
      app.inject({ method: 'POST', url: base + '/' + id + '/' + action, payload });
    const sign = (id: string, byte_size: number, content_type = 'image/png') =>
      post(id, 'photo-upload-url', { content_type, byte_size });
    const extract = (id: string, draft_photo_key: string) =>
      post(id, 'extract-palette', { draft_photo_key });
    async function upload(bytes: Buffer, content_type: string) {
      const [id, other] = sessions;
      const res = await sign(id, bytes.length, content_type);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const { upload_url, draft_photo_key, expires_in_sec } = res.json();
      expect(expires_in_sec).toBe(300);
      expect(draft_photo_key).toMatch(new RegExp('^drafts/' + id + '/[a-f0-9-]{36}\\.webp$'));
      expect((await extract(id, draft_photo_key)).statusCode).toBe(404);
      const put = await app.inject({
        method: 'PUT',
        url: upload_url,
        payload: bytes,
        headers: { 'content-type': content_type },
      });
      expect(put.statusCode).toBe(204);
      expect((await extract(other, draft_photo_key)).statusCode).toBe(400);
      return draft_photo_key;
    }
    it.each([
      ['#000000', 'png'],
      ['#ffffff', 'webp'],
      ['#a55477', 'jpeg'],
      ['#7f7f7f', 'png'],
      ['#ff0000', 'png'],
    ] as const)('returns repeatable, accessible %s %s palettes', async (background, format) => {
      const bytes = await sharp({ create: { width: 512, height: 2, channels: 3, background } })
        .toFormat(format)
        .toBuffer();
      const key = await upload(bytes, 'image/' + format);
      const res = await extract(sessions[0], key);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect((await extract(sessions[0], key)).body).toBe(res.body);
      const palette = DesignTokensV1Schema.shape.palette.parse(res.json().palette);
      expect(res.json()).toEqual({ palette });
      expect(palette.source).toBe('pca_photo');
      expect(palette.text_muted).not.toBe(palette.accent);
      const bg = contrast(palette.text_primary, palette.background);
      const surface = contrast(palette.text_primary, palette.surface);
      const mutedBg = contrast(palette.text_muted, palette.background);
      const mutedSurface = contrast(palette.text_muted, palette.surface);
      const buttonLabel = Math.max(
        contrast('#ffffff', palette.primary),
        contrast('#1c1917', palette.primary)
      );
      const accent = contrast(palette.accent, palette.background);
      expect(bg).toBeGreaterThanOrEqual(4.5);
      expect(surface).toBeGreaterThanOrEqual(4.5);
      expect(mutedBg).toBeGreaterThanOrEqual(4.5);
      expect(mutedSurface).toBeGreaterThanOrEqual(4.5);
      expect(buttonLabel).toBeGreaterThanOrEqual(4.5);
      expect(accent).toBeGreaterThanOrEqual(3);
      if (background === '#7f7f7f' || background === '#ff0000') {
        expect(palette.primary.toLowerCase()).not.toBe(background);
      }
      expect(palette.contrast.text_on_background).toBeCloseTo(bg, 2);
      expect(palette.contrast.text_on_surface).toBeCloseTo(surface, 2);
      expect(palette.contrast.accent_on_background).toBeCloseTo(accent, 2);
    });
    it('starts primary from the mid-luminance PCA swatch and adjusts dead-zone colors', async () => {
      const banded = Buffer.from([
        26, 26, 46, 26, 26, 46, 165, 84, 119, 165, 84, 119, 244, 237, 228, 244, 237, 228,
      ]);
      const bandedBytes = await sharp(banded, { raw: { width: 6, height: 1, channels: 3 } })
        .png()
        .toBuffer();
      const bandedKey = await upload(bandedBytes, 'image/png');
      const bandedRes = await extract(sessions[0], bandedKey);
      expect(bandedRes.statusCode).toBe(200);
      expect(bandedRes.json().palette.primary.toLowerCase()).toBe('#a55477');
      expect((await extract(sessions[0], bandedKey)).body).toBe(bandedRes.body);

      const raw = Buffer.from([255, 0, 0, 255, 0, 0, 0, 255, 0]);
      const bytes = await sharp(raw, { raw: { width: 3, height: 1, channels: 3 } })
        .png()
        .toBuffer();
      const key = await upload(bytes, 'image/png');
      const res = await extract(sessions[0], key);
      const { primary } = res.json().palette;
      expect(primary.toLowerCase()).toBe('#ee0000');
      expect(
        Math.max(contrast('#ffffff', primary), contrast('#1c1917', primary))
      ).toBeGreaterThanOrEqual(4.5);
      expect((await extract(sessions[0], key)).body).toBe(res.body);
    });
    it('rejects corrupt, spoofed and excessive pixel data', async () => {
      const png = (width: number) =>
        sharp({ create: { width, height: 4096, channels: 3, background: 'white' } })
          .png()
          .toBuffer();
      for (const bytes of [
        Buffer.from('bad'),
        Buffer.from('<svg/>'),
        (await png(1)).subarray(0, 25),
        await png(4097),
      ]) {
        const key = await upload(bytes, 'image/png');
        expect((await extract(sessions[0], key)).statusCode).toBe(422);
      }
      const key = await upload(await png(1), 'image/jpeg');
      expect((await extract(sessions[0], key)).statusCode).toBe(422);
    });
    it.each(['L29XFVmRAKc', 'mLIurLmSRAY', 'SiniLJkXhMc', 'IfjHaIoAoqE'])(
      'keeps %s as sample_photo with readable preview colors',
      async (sample_photo_id) => {
        const res = await post(sessions[0], 'extract-palette', { sample_photo_id });
        expect(res.statusCode).toBe(200);
        const palette = DesignTokensV1Schema.shape.palette.parse(res.json().palette);
        expect(res.json()).toEqual({ palette });
        expect(palette.source).toBe('sample_photo');
        expect(palette.text_muted).not.toBe(palette.accent);
        for (const color of [palette.text_primary, palette.text_muted]) {
          expect(contrast(color, palette.background)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(color, palette.surface)).toBeGreaterThanOrEqual(4.5);
        }
        expect(
          Math.max(contrast('#ffffff', palette.primary), contrast('#1c1917', palette.primary))
        ).toBeGreaterThanOrEqual(4.5);
        expect(contrast(palette.accent, palette.background)).toBeGreaterThanOrEqual(3);
        expect(
          (
            await post(sessions[0], 'extract-palette', {
              sample_photo_id: sample_photo_id.toLowerCase(),
            })
          ).statusCode
        ).toBe(400);
      }
    );
    it('enforces byte bounds and accepts only one allowlisted source', async () => {
      const [id] = sessions;
      for (const size of [0, 1.1, 2097153]) expect((await sign(id, size)).statusCode).toBe(400);
      for (const size of [1, 2097152]) expect((await sign(id, size)).statusCode).toBe(200);
      const sample = { sample_photo_id: 'L29XFVmRAKc' };
      for (const body of [
        { sample_photo_id: 'http://localhost' },
        { ...sample, draft_photo_key: 'bad' },
        { draft_photo_key: 'drafts/' + id + '/../x.webp' },
      ])
        expect((await post(id, 'extract-palette', body)).statusCode).toBe(400);
      expect((await post(id, 'extract-palette', sample)).statusCode).toBe(200);
      const { TENANT_ISOLATION_FIXTURES: F } = await import('@wedding/db');
      const tokens = F.coupleA.designTokens;
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: base + '/' + id,
            payload: {
              design_tokens: { ...tokens, palette: { ...tokens.palette, primary: '#ff' } },
            },
          })
        ).statusCode
      ).toBe(400);
    });
    it.each(['missing', 'expired', 'timeout', 'converted'] as const)(
      'blocks %s drafts before storage access',
      async (state) => {
        const id = randomUUID();
        if (state !== 'missing') {
          await db.quizSession.create({
            data: {
              id,
              status: state === 'timeout' ? 'draft' : state,
              expires_at: new Date(state === 'timeout' ? 0 : Date.now() + 60000),
            },
          });
          sessions.push(id);
        }
        const code = state === 'missing' ? 404 : state === 'converted' ? 409 : 410;
        expect((await sign(id, 1)).statusCode).toBe(code);
        expect(
          (await post(id, 'extract-palette', { sample_photo_id: 'L29XFVmRAKc' })).statusCode
        ).toBe(code);
      }
    );
  }
);
