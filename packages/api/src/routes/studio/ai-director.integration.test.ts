import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@wedding/db';
import { disconnectRedis, getCacheClient } from '../../config/redis/redis';
import { DesignTokensV1Schema, EDITORIAL_SECTION_TYPES } from './design';
import { hash } from './orders';
import { studioRoutes } from './studio';

const base = '/v1/studio/quiz-sessions';
const preset = {
  art_direction: 'editorial_magazine',
  visual_pacing: 'quiet_timeless',
  event_format: 'intimate_modern',
  locale: 'id',
  palette_source: 'preset',
};
const address = () => '2001:db8::' + randomUUID().slice(0, 4) + ':' + randomUUID().slice(0, 4);
const reply = (content: string) => Response.json({ choices: [{ message: { content } }] });
const prompt = (init?: RequestInit) => JSON.parse(String(init?.body)).messages[1].content;

describe.skipIf(process.env.REQUIRE_DB_INTEGRATION !== '1' || !process.env.DATABASE_URL)(
  'AI Director',
  () => {
    const app = Fastify();
    const ids: string[] = [];
    const provider = vi.fn<typeof fetch>();
    let db: PrismaClient;
    let ip: string;
    let tagline: string;
    const generate = (id: string, fields: object = {}, remoteAddress = ip) =>
      app.inject({
        method: 'POST',
        url: base + '/' + id + '/generate',
        remoteAddress,
        payload: { ...preset, tagline, ...fields },
      });
    const read = async (id: string) => (await app.inject(base + '/' + id)).json();
    async function create() {
      const res = await app.inject({ method: 'POST', url: base, payload: {} });
      expect(res.statusCode).toBe(201);
      const { id } = res.json();
      ids.push(id);
      return String(id);
    }
    beforeAll(async () => {
      if (
        !/^redis:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(
          process.env.UPSTASH_REDIS_CACHE_URL ?? ''
        )
      )
        throw new Error('Use an isolated local Redis');
      const { prisma, assertSafeSeedEnvironment } = await import('@wedding/db');
      assertSafeSeedEnvironment({
        databaseUrl: process.env.DATABASE_URL!,
        nodeEnv: process.env.NODE_ENV!,
      });
      db = prisma;
      vi.stubEnv('DRAFT_STORAGE_ADAPTER', 'local_mock');
      vi.stubEnv('AI_DIRECTOR_PROVIDER', 'llm');
      vi.stubEnv('AI_DIRECTOR_API_KEY', randomUUID());
      vi.stubGlobal('fetch', provider);
      await getCacheClient()!.connect();
      app.register(studioRoutes, { db, secret: randomUUID() });
    });
    beforeEach(() => {
      ip = address();
      tagline = randomUUID();
      provider.mockReset().mockImplementation(async (_, init) => reply(prompt(init)));
    });
    afterAll(async () => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await app.close();
      await disconnectRedis();
      if (db) {
        await db.quizSession.deleteMany({ where: { id: { in: ids } } });
        await db.$disconnect();
      }
    });

    it('replays normalized input for free after exhaustion and persists every result', async () => {
      const id = await create();
      const redis = getCacheClient()!;
      const set = vi.spyOn(redis, 'set');
      const first = await generate(id, { tagline: ' ' + tagline + ' ', couple_song_hint: '  ' });
      expect(first.statusCode).toBe(200);
      expect(first.headers['cache-control']).toBe('no-store');
      const tokens = DesignTokensV1Schema.parse(first.json().design_tokens);
      expect(tokens.copy).toMatchObject({ tagline, couple_song_hint: null });
      expect(tokens.sections_order).toEqual(EDITORIAL_SECTION_TYPES);
      expect(first.json()).toEqual({
        quiz_session_id: id,
        status: 'generated',
        design_tokens: tokens,
        cache_hit: false,
        ai_fallback: false,
        remaining_generations: 2,
      });
      const key = String(set.mock.calls[0][0]);
      set.mockRestore();
      expect(key).toMatch(/^[a-z0-9:{}-]+:[a-f0-9]{64}$/);
      expect(await redis.ttl(key)).toBeGreaterThanOrEqual(86398);
      expect(await redis.ttl(key)).toBeLessThanOrEqual(86400);
      expect((await generate(id, { couple_song_hint: null })).json()).toMatchObject({
        cache_hit: true,
        remaining_generations: 2,
      });
      expect((await generate(id, { locale: 'en' })).json().remaining_generations).toBe(1);
      expect(
        (await generate(id, { couple_song_hint: 'Melody' })).json().remaining_generations
      ).toBe(0);
      expect((await generate(id, { visual_pacing: 'bold_kinetic' })).statusCode).toBe(429);
      expect((await generate(id)).json()).toMatchObject({
        cache_hit: true,
        ai_fallback: false,
        remaining_generations: 0,
      });
      expect(await read(id)).toMatchObject({ status: 'generated', design_tokens: tokens });
      const other = await create();
      expect((await generate(other, {}, address())).json()).toMatchObject({
        quiz_session_id: other,
        cache_hit: true,
        remaining_generations: 3,
      });
      expect(await read(other)).toMatchObject({ status: 'generated', design_tokens: tokens });
      expect(provider).toHaveBeenCalledTimes(3);
      await redis.set(key, '{}', 'EX', 60);
      expect((await generate(id)).statusCode).toBe(429);
      expect(provider).toHaveBeenCalledTimes(3);
    });
    it('keeps valid editorial copy and separates changes to the choices', async () => {
      const id = await create();
      provider.mockImplementationOnce(async (_, init) => {
        const design = JSON.parse(prompt(init));
        design.copy.story_intro = 'Pertemuan pertama kami';
        return reply(JSON.stringify(design));
      });
      const first = (await generate(id)).json();
      expect(first.design_tokens.copy.story_intro).toBe('Pertemuan pertama kami');
      expect((await generate(id)).json()).toMatchObject({
        cache_hit: true,
        design_tokens: first.design_tokens,
      });
      expect(
        (await generate(id, { event_format: 'modern_heritage' })).json().remaining_generations
      ).toBe(1);
      expect(
        (await generate(id, { visual_pacing: 'bold_kinetic' })).json().remaining_generations
      ).toBe(0);
      expect(provider).toHaveBeenCalledTimes(3);
    });

    it('does not partially charge a session when Redis contains a malformed IP count', async () => {
      const id = await create();
      const redis = getCacheClient()!;
      const key = 'studio:{director}:ip:' + hash(ip);
      await redis.set(key, '1.5', 'EX', 60);
      expect((await generate(id)).statusCode).toBe(503);
      expect(provider).not.toHaveBeenCalled();
      expect((await generate(id, {}, address())).json().remaining_generations).toBe(2);
    });

    it.each(['session', 'ip'])(
      'reserves both limits atomically across parallel %s misses',
      async (limit) => {
        const id = await create();
        const jobs = await Promise.all(
          Array.from({ length: 7 }, async () => ({
            id: limit === 'session' ? id : await create(),
            ip: limit === 'ip' ? ip : address(),
          }))
        );
        const results = await Promise.all(
          jobs.map((job) => generate(job.id, { tagline: randomUUID() }, job.ip))
        );
        expect(results.map((r) => r.statusCode).sort()).toEqual([
          200, 200, 200, 429, 429, 429, 429,
        ]);
        expect(
          results
            .filter((r) => r.statusCode === 200)
            .map((r) => r.json().remaining_generations)
            .sort()
        ).toEqual([0, 1, 2]);
        expect(provider).toHaveBeenCalledTimes(3);
        const denied = jobs[results.findIndex((r) => r.statusCode === 429)];
        const next = await generate(
          limit === 'session' ? await create() : denied.id,
          {},
          limit === 'ip' ? address() : denied.ip
        );
        expect(next.json().remaining_generations).toBe(2);
      }
    );

    it.each(['L29XFVmRAKc', 'mLIurLmSRAY', 'SiniLJkXhMc', 'IfjHaIoAoqE'])(
      'uses the extracted sample %s',
      async (sample_photo_id) => {
        const id = await create();
        const { palette } = (
          await app.inject({
            method: 'POST',
            url: base + '/' + id + '/extract-palette',
            payload: { sample_photo_id },
          })
        ).json();
        const result = await generate(id, {
          palette_source: 'sample_photo',
          sample_photo_id,
          tagline: undefined,
        });
        expect(result.json().design_tokens).toMatchObject({
          palette,
          copy: { tagline: '', couple_song_hint: null },
        });
      }
    );

    it('binds PCA reads to the session and sends only structured text to the provider', async () => {
      const id = await create();
      const upload = async (bytes: Buffer) => {
        const { draft_photo_key, upload_url } = (
          await app.inject({
            method: 'POST',
            url: base + '/' + id + '/photo-upload-url',
            payload: { content_type: 'image/png', byte_size: bytes.length },
          })
        ).json();
        await app.inject({
          method: 'PUT',
          url: upload_url,
          headers: { 'content-type': 'image/png' },
          payload: bytes,
        });
        return { palette_source: 'pca_photo', draft_photo_key };
      };
      expect((await generate(id, await upload(Buffer.from('corrupt')))).statusCode).toBe(422);
      expect(
        (
          await generate(id, {
            palette_source: 'pca_photo',
            draft_photo_key: 'drafts/' + id + '/' + randomUUID() + '.webp',
          })
        ).statusCode
      ).toBe(404);
      const photo = await upload(
        await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } })
          .png()
          .toBuffer()
      );
      expect((await generate(await create(), photo)).statusCode).toBe(400);
      const result = await generate(id, photo);
      expect(result.json().design_tokens.palette.source).toBe('pca_photo');
      expect(provider).toHaveBeenCalledTimes(1);
      const body = String(provider.mock.calls[0][1]?.body);
      expect(body).not.toMatch(/drafts\/|image_url|base64|https?:\/\//);
      expect(body).not.toContain(id);
      expect(JSON.parse(body).max_completion_tokens).toBeLessThanOrEqual(1500);
    });

    it.each(['converted', 'expired'] as const)(
      'rechecks %s under lock after provider I/O',
      async (status) => {
        const id = await create();
        const expected = status === 'converted' ? 409 : 410;
        provider.mockImplementationOnce(async (_, init) => {
          await db.quizSession.update({ where: { id }, data: { status } });
          return reply(prompt(init));
        });
        expect((await generate(id)).statusCode).toBe(expected);
        expect((await generate(id)).statusCode).toBe(expected);
        expect((await generate(randomUUID())).statusCode).toBe(404);
        expect(provider).toHaveBeenCalledTimes(1);
        expect(await db.quizSession.findUnique({ where: { id } })).toMatchObject({
          status,
          design_tokens: null,
        });
      }
    );

    it.each([
      'network',
      'invalid JSON',
      'schema',
      'font',
      'easing',
      'hex',
      'contrast',
      'button',
      'sections',
      'oversize',
      'markup',
      'timeout',
    ])(
      'persists a safe deterministic fallback on %s',
      async (failure) => {
        const id = await create();
        provider.mockImplementationOnce(async (_, init) => {
          if (failure === 'network') throw new Error('private details');
          if (failure === 'timeout')
            return new Promise<Response>((_, reject) =>
              init!.signal!.addEventListener('abort', () => reject(new Error('timeout')))
            );
          if (failure === 'invalid JSON') return reply('{');
          const tokens = JSON.parse(prompt(init));
          if (failure === 'schema') tokens.schema_version = '2';
          if (failure === 'font') tokens.typography.heading_family = 'serif; color:red';
          if (failure === 'easing') tokens.motion.easing = 'url(evil)';
          if (failure === 'hex') tokens.palette.text_primary = '#fff';
          if (failure === 'contrast') tokens.palette.accent = tokens.palette.background;
          if (failure === 'button') tokens.palette.primary = '#797979';
          if (failure === 'sections') tokens.sections_order.reverse();
          if (failure === 'oversize') tokens.copy.opening_note = 'x'.repeat(50000);
          if (failure === 'markup') tokens.copy.opening_note = '<script>alert(1)</script>';
          return reply(JSON.stringify(tokens));
        });
        const start = performance.now();
        const result = await generate(id);
        const elapsed = performance.now() - start;
        if (failure === 'timeout') {
          process.stdout.write('AI timeout latency ' + Math.round(elapsed) + ' ms\n');
          expect(elapsed).toBeGreaterThanOrEqual(3450);
        }
        expect(elapsed).toBeLessThan(5000);
        expect(result.statusCode).toBe(200);
        expect(result.json()).toMatchObject({
          status: 'generated',
          cache_hit: false,
          ai_fallback: true,
          remaining_generations: 2,
        });
        const tokens = DesignTokensV1Schema.parse(result.json().design_tokens);
        expect(tokens).toEqual(JSON.parse(prompt(provider.mock.calls[0][1])));
        expect(await read(id)).toMatchObject({ status: 'generated', design_tokens: tokens });
      },
      7000
    );
  }
);
