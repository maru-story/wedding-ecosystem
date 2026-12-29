import { randomUUID } from 'node:crypto';
import {
  LocalDraftStorage,
  localPutPath,
  MAX_BYTES,
  PUT_SECONDS,
  imageTypes,
  resolveDraftStorage,
  uploadSchema,
} from './draft-storage';
import { extractionSchema, photoPalette, samplePalette } from './palette';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient, QuizSession } from '@wedding/db';
import { z } from 'zod';
import { validate } from '../../middleware/validate';
import {
  setPassword,
  quote,
  upgrade,
  listCoupleSections,
  reorderCoupleSections,
  reorderCoupleSectionsSchema,
  updateCoupleSection,
  updateCoupleSectionSchema,
  getCoupleDesign,
  updateCoupleDesign,
} from './couple';
import { generateDesign, generationSchema } from './ai-director';
import { resolveAiDirector } from './ai-director-adapter';
import { quizSchema } from './design';
import { callbackSchema, resolveGateway, validReceipt } from './gateway';
import {
  DAY,
  StudioError,
  checkQuiz,
  lockQuiz,
  checkoutSchema,
  checkout,
  handleOrderPaid,
  handleFailure,
  orderStatus,
} from './orders';

const base = '/v1/studio/quiz-sessions';
const passwordSchema = z
  .object({
    token: z.string().trim().min(1),
    password: z
      .string()
      .min(8)
      .refine((value) => Buffer.byteLength(value) <= 72, 'Kata sandi melebihi 72 byte'),
  })
  .strict();
const eventParams = z.object({ eventId: z.string().uuid().toLowerCase() });
const sectionParams = z.object({
  eventId: z.string().uuid().toLowerCase(),
  sectionId: z.string().uuid().toLowerCase(),
});
const target = z.object({ target_tier: z.enum(['lite', 'editorial', 'signature']) }).strict();
const keySchema = z.string().trim().min(1).max(200);
const params = z.object({ id: z.string().uuid() });
function publicQuiz({ tenant_id: _tenant, event_id: _event, ...quiz }: QuizSession) {
  return quiz;
}

export async function studioRoutes(
  app: FastifyInstance,
  { db, secret }: { db: PrismaClient; secret: string }
) {
  const gateway = resolveGateway();
  app.setErrorHandler((error, request, reply) => {
    if (!(error instanceof StudioError)) {
      if (
        error instanceof Error &&
        'statusCode' in error &&
        typeof error.statusCode === 'number' &&
        error.statusCode < 500
      )
        throw error;
      request.log.error({ requestId: request.id }, 'Studio request failed');
      return reply.code(500).send({
        success: false,
        error: { code: 'STUDIO_500', message: 'Terjadi kesalahan internal' },
      });
    }
    return reply.status(error.statusCode).send({
      success: false,
      error: { code: error.code, message: error.message },
    });
  });
  app.addHook('onRequest', async (_, reply) => {
    reply.header('Cache-Control', 'no-store');
  });
  app.post('/v1/auth/set-password', async (req, reply) => {
    const body = validate(req.body, passwordSchema, reply);
    if (!body) return reply;
    return setPassword(db, secret, body.token, body.password);
  });
  const upgradeUrl = '/v1/couple/events/:eventId/upgrade';
  const coupleEventUrl = '/v1/couple/events/:eventId';
  const protectedRoute = { onRequest: app.authenticate, config: { allowCouple: true } };
  app.get(coupleEventUrl + '/sections', protectedRoute, async (req, reply) => {
    const params = validate(req.params, eventParams, reply);
    if (!params) return reply;
    return listCoupleSections(db, req.user!, params.eventId);
  });
  app.patch(coupleEventUrl + '/sections/reorder', protectedRoute, async (req, reply) => {
    const params = validate(req.params, eventParams, reply);
    if (!params) return reply;
    const body = validate(req.body, reorderCoupleSectionsSchema, reply);
    if (!body) return reply;
    return reorderCoupleSections(db, req.user!, params.eventId, body.section_ids);
  });
  app.patch(coupleEventUrl + '/sections/:sectionId', protectedRoute, async (req, reply) => {
    const params = validate(req.params, sectionParams, reply);
    if (!params) return reply;
    const body = validate(req.body, updateCoupleSectionSchema, reply);
    if (!body) return reply;
    return updateCoupleSection(db, req.user!, params.eventId, params.sectionId, body);
  });
  app.get(coupleEventUrl + '/design', protectedRoute, async (req, reply) => {
    const params = validate(req.params, eventParams, reply);
    if (!params) return reply;
    return getCoupleDesign(db, req.user!, params.eventId);
  });
  app.patch(coupleEventUrl + '/design', protectedRoute, async (req, reply) => {
    const params = validate(req.params, eventParams, reply);
    if (!params) return reply;
    return updateCoupleDesign(db, req.user!, params.eventId, req.body);
  });
  app.get(upgradeUrl + '-quote', protectedRoute, async (req, reply) => {
    const params = validate(req.params, eventParams, reply);
    if (!params) return reply;
    const query = validate(req.query, target, reply);
    if (!query) return reply;
    return quote(db, req.user!, params.eventId, query.target_tier);
  });
  app.post(upgradeUrl, protectedRoute, async (req, reply) => {
    const params = validate(req.params, eventParams, reply);
    if (!params) return reply;
    const body = validate(req.body, target, reply);
    if (!body) return reply;
    const key = validate(req.headers['idempotency-key'], keySchema, reply);
    if (!key) return reply;
    const result = await upgrade(db, gateway, req.user!, params.eventId, body.target_tier, key);
    return reply.code(201).send(result);
  });
  app.post(base, async (req, reply) => {
    const input = validate(req.body === undefined ? {} : req.body, quizSchema, reply);
    if (!input) return reply;
    const quiz = await db.quizSession.create({
      data: { ...input, expires_at: new Date(Date.now() + 14 * DAY) },
    });
    return reply.code(201).send(publicQuiz(quiz));
  });
  app.get(base + '/:id', async (req, reply) => {
    const where = validate(req.params, params, reply);
    if (!where) return reply;
    return publicQuiz(checkQuiz(await db.quizSession.findUnique({ where }), 'read'));
  });
  app.patch(base + '/:id', async (req, reply) => {
    const where = validate(req.params, params, reply);
    if (!where) return reply;
    const data = validate(req.body, quizSchema, reply);
    if (!data) return reply;
    return db.$transaction(async (tx) => {
      await lockQuiz(tx, where.id);
      return publicQuiz(await tx.quizSession.update({ where, data }));
    });
  });
  const storage = resolveDraftStorage();
  const director = resolveAiDirector();
  app.post(base + '/:id/generate', { bodyLimit: 4096 }, async (req, reply) => {
    const where = validate(req.params, params, reply);
    if (!where) return reply;
    const input = validate(req.body, generationSchema(where.id), reply);
    if (!input) return reply;
    return generateDesign(db, where.id, req.ip, input, storage, director);
  });
  if (storage instanceof LocalDraftStorage) {
    app.addContentTypeParser(
      [...imageTypes],
      { parseAs: 'buffer', bodyLimit: MAX_BYTES },
      (_, body, done) => done(null, body)
    );
    app.put(localPutPath + ':id', { bodyLimit: MAX_BYTES }, async (req, reply) => {
      const path = validate(req.params, params, reply);
      if (!path) return reply;
      storage.put(path.id, req.headers['content-type'], req.body);
      return reply.code(204).send();
    });
  }
  app.post(base + '/:id/photo-upload-url', async (req, reply) => {
    const where = validate(req.params, params, reply);
    if (!where) return reply;
    const input = validate(req.body, uploadSchema, reply);
    if (!input) return reply;
    const session = checkQuiz(await db.quizSession.findUnique({ where }), 'write');
    if (!storage) throw new StudioError(503, 'Penyimpanan foto belum tersedia');
    const draft_photo_key = 'drafts/' + session.id + '/' + randomUUID() + '.webp';
    return {
      upload_url: await storage.sign(draft_photo_key, input),
      draft_photo_key,
      expires_in_sec: PUT_SECONDS,
    };
  });
  app.post(base + '/:id/extract-palette', async (req, reply) => {
    const where = validate(req.params, params, reply);
    if (!where) return reply;
    const input = validate(req.body, extractionSchema(where.id), reply);
    if (!input) return reply;
    checkQuiz(await db.quizSession.findUnique({ where }), 'write');
    if ('sample_photo_id' in input) return { palette: samplePalette(input.sample_photo_id) };
    if (!storage) throw new StudioError(503, 'Penyimpanan foto belum tersedia');
    return { palette: await photoPalette(await storage.get(input.draft_photo_key)) };
  });
  app.post('/v1/studio/checkout', async (req, reply) => {
    const key = validate(req.headers['idempotency-key'], keySchema, reply);
    if (!key) return reply;
    const input = validate(req.body, checkoutSchema, reply);
    if (!input) return reply;
    if (!gateway) throw new StudioError(503, 'Pembayaran belum tersedia');
    return checkout(db, gateway, secret, input, key);
  });
  app.get('/v1/studio/orders/:orderId/status', async (req, reply) => {
    const path = validate(req.params, z.object({ orderId: z.string().uuid() }), reply);
    if (!path) return reply;
    const token =
      req.headers['x-order-receipt-token'] ??
      req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    if (typeof token !== 'string' || !validReceipt(secret, path.orderId, token))
      throw new StudioError(401, 'Bukti pesanan tidak valid');
    return orderStatus(db, path.orderId);
  });
  if (!gateway || process.env.NODE_ENV === 'production') return;
  app.post('/v1/payments/dev-mock/simulate', async (req, reply) => {
    if (process.env.NODE_ENV === 'production' || process.env.PAYMENT_ADAPTER !== 'dev_mock')
      return reply.code(403).send();
    const body = validate(req.body, callbackSchema, reply);
    if (!body) return reply;
    const payload = gateway.verifyCallback(body);
    if (payload.outcome === 'paid') await handleOrderPaid(db, payload.order_id, payload);
    else await handleFailure(db, payload);
    return { success: true };
  });
}
