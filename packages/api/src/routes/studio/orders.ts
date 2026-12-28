import { createHash, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import type { PrismaClient, Prisma, QuizSession, Order, InvitationTier } from '@wedding/db';
import { DesignTokensV1Schema, invitation } from './design';
import { receipt, type PaymentGatewayAdapter, type Callback } from './gateway';

export const DAY = 86400000;
export const TIER_ENTITLEMENTS = {
  lite: { amount_due: 99000, active_days: 90, max_guests: 150, watermark_enabled: true },
  editorial: { amount_due: 229000, active_days: 365, max_guests: 500, watermark_enabled: false },
  signature: { amount_due: 349000, active_days: 365, max_guests: 1500, watermark_enabled: false },
} as const;
export const checkoutSchema = z.object({
  quiz_session_id: z.string().uuid(),
  tier: z.enum(['lite', 'editorial', 'signature']),
  customer_email: z.string().trim().toLowerCase().email().max(254),
  couple_name: z.string().trim().min(1).max(160),
  event_slug: z
    .string()
    .max(80)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
    .optional(),
  event_date: z.string().datetime({ offset: true }).optional(),
});
type Input = z.infer<typeof checkoutSchema>;
type Tx = Prisma.TransactionClient;
export class StudioError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly code = 'STUDIO_' + statusCode
  ) {
    super(message);
  }
}
export function checkQuiz(quiz: QuizSession | null, action: 'read' | 'write' | 'payment') {
  if (!quiz) throw new StudioError(404, 'Sesi tidak ditemukan');
  if (action !== 'read' && quiz.status === 'converted')
    throw new StudioError(409, 'Sesi sudah digunakan');
  if (action === 'payment') return quiz;
  if (quiz.status === 'expired' || quiz.expires_at.getTime() <= Date.now())
    throw new StudioError(410, 'Sesi kedaluwarsa');
  return quiz;
}

export async function lockQuiz(tx: Tx, id: string, action: 'write' | 'payment' = 'write') {
  await tx.$queryRaw`SELECT id FROM quiz_sessions WHERE id=${id}::uuid FOR UPDATE`;
  return checkQuiz(await tx.quizSession.findUnique({ where: { id } }), action);
}

export function hash(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

// users has only @@unique([tenant_id, email]); live login looks users up globally by email or
// username, so Studio must never create a second account for an address any user already holds.
async function claimEmail(tx: Tx, rawEmail: string) {
  const email = rawEmail.trim().toLowerCase();
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${'studio:email:' + email}))`;
  const existing = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM users
    WHERE lower(trim(email)) = ${email} OR lower(trim(username)) = ${email}
    LIMIT 1`;
  if (existing.length)
    throw new StudioError(409, 'Email sudah terdaftar', 'EMAIL_ALREADY_REGISTERED');
  return email;
}

export async function checkout(
  db: PrismaClient,
  gateway: PaymentGatewayAdapter,
  secret: string,
  input: Input,
  idempotency_key: string
) {
  const normalized = { ...input, customer_email: input.customer_email.trim().toLowerCase() };
  const { tier, quiz_session_id } = normalized;
  const fingerprint = hash(JSON.stringify([idempotency_key, normalized]));
  const order = await db.$transaction(async (tx) => {
    const where = { idempotency_key };
    const existing = await lockKey(tx, idempotency_key);
    if (existing) return existing;
    const quiz = await lockQuiz(tx, quiz_session_id);
    const concurrent = await tx.order.findUnique({ where });
    if (concurrent) return concurrent;
    if (!DesignTokensV1Schema.safeParse(quiz.design_tokens).success)
      throw new StudioError(400, 'Desain belum lengkap');
    const id = randomUUID(),
      amount_due = TIER_ENTITLEMENTS[tier].amount_due;
    await tx.order.updateMany({
      where: {
        quiz_session_id,
        status: 'pending',
        payment_gateway: 'dev_mock',
        created_at: { lte: new Date(Date.now() - DAY) },
      },
      data: { status: 'expired', raw_webhook_payload: {} },
    });
    const pending = await tx.order.findFirst({
      where: { quiz_session_id, status: 'pending' },
      select: { id: true },
    });
    if (pending) throw new StudioError(409, 'Pembayaran sedang berlangsung');
    const email = await claimEmail(tx, normalized.customer_email);
    const claimed = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM orders
      WHERE status = 'pending' AND quiz_session_id IS DISTINCT FROM ${quiz_session_id}::uuid
        AND created_at > NOW() - INTERVAL '1 day'
        AND lower(trim(raw_webhook_payload->>'customer_email')) = ${email}
      LIMIT 1`;
    if (claimed.length)
      throw new StudioError(409, 'Email sudah terdaftar', 'EMAIL_ALREADY_REGISTERED');
    // Pending orders retain buyer details only until the first terminal callback.
    await tx.order.createMany({
      skipDuplicates: true,
      data: [
        {
          id,
          idempotency_key,
          tier,
          quiz_session_id,
          amount_due,
          payment_gateway: 'dev_mock',
          gateway_invoice_id: fingerprint,
          raw_webhook_payload: normalized,
        },
      ],
    });
    return tx.order.findUniqueOrThrow({ where });
  });
  if (order.gateway_invoice_id !== fingerprint || order.payment_gateway !== 'dev_mock')
    throw new StudioError(409, 'Kunci sudah digunakan');
  const expires_at = new Date(order.created_at.getTime() + DAY);
  const { payment_url } = gateway.createCheckout({
    order_id: order.id,
    amount_due: order.amount_due,
  });
  return {
    order_id: order.id,
    amount_due: order.amount_due,
    currency: order.currency,
    payment_url,
    expires_at,
    order_receipt_token: receipt(secret, order.id, expires_at.getTime()),
  };
}

async function createEvent(tx: Tx, input: Input, tenant_id: string, order: Order) {
  const [bride_name, groom_name = ''] = input.couple_name.split(/\s*&\s*/, 2);
  const slug =
    input.event_slug ||
    input.couple_name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') ||
    'wedding';
  const event = {
    id: randomUUID(),
    tenant_id,
    slug,
    bride_name,
    groom_name,
    event_date: input.event_date ?? order.created_at,
    venue_name: '',
    venue_address: '',
    venue_maps_url: '',
    akad_start: '',
    akad_end: '',
    resepsi_start: '',
    resepsi_end: '',
  };
  const inserted = await tx.event.createMany({ data: [event], skipDuplicates: true });
  if (!inserted.count) {
    const fallback = slug + '-' + order.id;
    await tx.event.create({ data: { ...event, slug: fallback } });
    await tx.auditLog.create({
      data: {
        tenant_id,
        action: 'event.slug_collision',
        request_id: order.id,
        metadata: { slug, fallback },
      },
    });
  }
  return event.id;
}

async function createOwner(tx: Tx, input: Input, tenant_id: string, paid_at: Date) {
  const email = await claimEmail(tx, input.customer_email);
  const password_hash = await bcrypt.hash(randomBytes(32).toString('hex'), 10);
  const user = await tx.user.create({
    data: {
      tenant_id,
      password_hash,
      email,
      name: input.couple_name,
      role: 'client',
    },
  });
  await tx.userPasswordSetupToken.create({
    data: {
      tenant_id,
      user_id: user.id,
      initial_password_hash: password_hash,
      token_hash: hash(randomBytes(32)),
      expires_at: new Date(paid_at.getTime() + DAY),
    },
  });
}

async function configure(
  tx: Tx,
  quiz: QuizSession,
  order: Order,
  tenant_id: string,
  event_id: string,
  paid_at: Date
) {
  const tokens = DesignTokensV1Schema.parse(quiz.design_tokens);
  const { tier } = order;
  const { max_guests, watermark_enabled, active_days } = TIER_ENTITLEMENTS[tier];
  const sections = tokens.sections_order.filter((s) => s !== 'gift' && s !== 'messages');
  const active_sections =
    sections.length === 7 && new Set(sections).size === 7
      ? sections
      : (['cover', 'bride_groom', 'story', 'akad_resepsi', 'gallery', 'rsvp', 'closing'] as const);
  await tx.eventConfig.create({
    data: {
      event_id,
      tier,
      max_guests,
      watermark_enabled,
      active_until: new Date(paid_at.getTime() + active_days * DAY),
      theme_config: { invitation: invitation(tokens) },
      active_sections,
    },
  });
  await tx.invitationDesign.create({
    data: {
      tenant_id,
      event_id,
      source_quiz_session_id: quiz.id,
      tokens,
      schema_version: tokens.schema_version,
      art_direction: tokens.art_direction,
    },
  });
  await tx.invitationSection.createMany({
    data: active_sections.map((section_type, i) => ({ event_id, section_type, sort_order: i + 1 })),
  });
}

// The unique order key covers the first request. A pending upgrade can also be reused by other keys.
export async function lockKey(tx: Tx, idempotency_key: string) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${'studio:key:' + idempotency_key}))`;
  return tx.order.findFirst({
    where: {
      OR: [
        { idempotency_key },
        {
          order_type: 'upgrade',
          raw_webhook_payload: { path: ['aliases'], array_contains: [hash(idempotency_key)] },
        },
      ],
    },
  });
}

export async function upgradeQuote(
  tx: Tx,
  tenant_id: string,
  event_id: string,
  target_tier: InvitationTier
) {
  const [config] = await tx.$queryRaw<{ tier: InvitationTier | null }[]>`
    SELECT c.tier FROM event_configs c JOIN events e ON e.id=c.event_id
    JOIN tenants t ON t.id=e.tenant_id AND t.kind='couple' AND t.is_active
    WHERE c.event_id=${event_id}::uuid AND e.tenant_id=${tenant_id}::uuid FOR UPDATE OF c`;
  const current_tier = config?.tier;
  const target_price = TIER_ENTITLEMENTS[target_tier].amount_due;
  if (!current_tier || TIER_ENTITLEMENTS[current_tier].amount_due >= target_price)
    throw new StudioError(409, 'Perubahan paket tidak valid', 'INVALID_TIER_TRANSITION');
  const paid = await tx.order.aggregate({
    where: { tenant_id, event_id, status: 'paid' },
    _sum: { amount_due: true },
  });
  const total_paid = paid._sum.amount_due ?? 0;
  return {
    current_tier,
    target_tier,
    total_paid,
    target_price,
    amount_due: Math.max(0, target_price - total_paid),
    currency: 'IDR',
  };
}

async function applyUpgrade(tx: Tx, order: Order, payload: Callback) {
  const { tenant_id, event_id, tier } = order;
  if (!tenant_id || !event_id || order.currency !== 'IDR')
    throw new StudioError(409, 'Pesanan tidak aktif');
  const { amount_due } = await upgradeQuote(tx, tenant_id, event_id, tier);
  if (order.amount_due !== amount_due) throw new StudioError(409, 'Jumlah pembayaran tidak sesuai');
  const paid_at = new Date();
  const { active_days, max_guests, watermark_enabled } = TIER_ENTITLEMENTS[tier];
  const until = new Date(paid_at.getTime() + active_days * DAY);
  await tx.$executeRaw`
    UPDATE event_configs c SET tier=${tier}::"InvitationTier", max_guests=${max_guests},
      watermark_enabled=${watermark_enabled}, active_until=GREATEST(c.active_until,${until}), updated_at=NOW()
    FROM events e WHERE c.event_id=e.id AND e.id=${event_id}::uuid AND e.tenant_id=${tenant_id}::uuid`;
  await tx.$executeRaw`
    UPDATE orders SET status='paid', paid_at=${paid_at}, updated_at=NOW(),
      raw_webhook_payload=COALESCE(raw_webhook_payload,'{}') || ${JSON.stringify(payload)}::jsonb
    WHERE id=${order.id}::uuid AND tenant_id=${tenant_id}::uuid`;
}

export function handleOrderPaid(db: PrismaClient, orderId: string, payload: Callback) {
  return db.$transaction(async (tx) => {
    // Reused checkout keys update the order under the event lock. Keep the same lock order here.
    await tx.$queryRaw`
      SELECT c.id FROM event_configs c JOIN orders o ON o.event_id=c.event_id
      JOIN events e ON e.id=c.event_id AND e.tenant_id=o.tenant_id
      WHERE o.id=${orderId}::uuid AND o.order_type='upgrade' FOR UPDATE OF c`;
    await tx.$queryRaw`SELECT id FROM orders WHERE id=${orderId}::uuid FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order || order.payment_gateway !== 'dev_mock')
      throw new StudioError(404, 'Pesanan tidak ditemukan');
    if (order.status === 'paid') return;
    if (order.status !== 'pending' || order.created_at.getTime() + DAY <= Date.now())
      throw new StudioError(409, 'Pesanan tidak aktif');
    if (order.order_type === 'upgrade') return applyUpgrade(tx, order, payload);
    if (!order.quiz_session_id) throw new StudioError(409, 'Pesanan tidak aktif');
    const quiz = await lockQuiz(tx, order.quiz_session_id, 'payment');
    const input = checkoutSchema.parse(order.raw_webhook_payload);
    const paid_at = new Date();
    const { id: tenant_id } = await tx.tenant.create({
      data: { kind: 'couple', slug: 'couple-' + order.id, name: input.couple_name },
    });
    await createOwner(tx, input, tenant_id, paid_at);
    const event_id = await createEvent(tx, input, tenant_id, order);
    await configure(tx, quiz, order, tenant_id, event_id, paid_at);
    await tx.order.update({
      where: { id: order.id },
      data: { status: 'paid', paid_at, tenant_id, event_id, raw_webhook_payload: payload },
    });
    await tx.quizSession.update({
      where: { id: quiz.id },
      data: { status: 'converted', converted_at: paid_at, tenant_id, event_id },
    });
  });
}

export async function handleFailure(db: PrismaClient, payload: Callback) {
  const where = {
    id: payload.order_id,
    payment_gateway: 'dev_mock',
  };
  const count = await db.$executeRaw`
    UPDATE orders SET status=${payload.outcome}::"OrderStatus", updated_at=NOW(),
      raw_webhook_payload = CASE WHEN order_type='upgrade' THEN COALESCE(raw_webhook_payload,'{}')
        ELSE '{}'::jsonb END || ${JSON.stringify(payload)}::jsonb
    WHERE id=${payload.order_id}::uuid AND payment_gateway='dev_mock' AND status='pending'`;
  if (!count && !(await db.order.findUnique({ where })))
    throw new StudioError(404, 'Pesanan tidak ditemukan');
}

export async function orderStatus(db: PrismaClient, id: string) {
  const order = await db.order.findUnique({
    where: { id },
    select: {
      status: true,
      tier: true,
      tenant_id: true,
      event: { select: { slug: true, tenant_id: true } },
    },
  });
  if (!order) throw new StudioError(404, 'Pesanan tidak ditemukan');
  const { status, tier, tenant_id, event } = order;
  const result = { status, tier, event_slug: event?.tenant_id === tenant_id ? event.slug : null };
  if (status !== 'paid' || !tenant_id || event?.tenant_id !== tenant_id) return result;
  const token = randomBytes(32).toString('base64url');
  const count = await db.$executeRaw`
    UPDATE user_password_setup_tokens AS s
    SET token_hash = ${hash(token)}, updated_at = NOW()
    FROM users AS u
    WHERE s.tenant_id = ${tenant_id}::uuid AND u.tenant_id = s.tenant_id AND u.id = s.user_id
      AND s.used_at IS NULL AND s.expires_at > NOW() AND u.password_hash = s.initial_password_hash`;
  return count === 1 ? { ...result, set_password_token: token } : result;
}
