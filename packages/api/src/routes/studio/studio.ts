import type { FastifyInstance } from 'fastify';
import type { PrismaClient, QuizSession } from '@wedding/db';
import { z } from 'zod';
import { validate } from '../../middleware/validate';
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
      return reply
        .code(500)
        .send({
          success: false,
          error: { code: 'STUDIO_500', message: 'Terjadi kesalahan internal' },
        });
    }
    return reply.status(error.statusCode).send({
      success: false,
      error: { code: 'STUDIO_' + error.statusCode, message: error.message },
    });
  });
  app.addHook('onRequest', async (_, reply) => {
    reply.header('Cache-Control', 'no-store');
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
  app.post('/v1/studio/checkout', async (req, reply) => {
    const key = validate(req.headers['idempotency-key'], z.string().trim().min(1).max(200), reply);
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
