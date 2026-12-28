import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import type { InvitationTier, PrismaClient, Prisma, User } from '@wedding/db';
import type { AuthUser } from '@wedding/shared';
import type { PaymentGatewayAdapter } from './gateway';
import { DAY, StudioError, hash, lockKey, upgradeQuote } from './orders';

type Setup = Pick<User, 'id' | 'tenant_id' | 'name' | 'email' | 'role'> & {
  setup_id: string;
  event_id: string;
};

export function setPassword(db: PrismaClient, secret: string, token: string, password: string) {
  return db.$transaction(async (tx) => {
    // Rotation updates the setup row. Acquire it before the user lock and recheck both predicates.
    const rows = await tx.$queryRaw<Setup[]>`
      SELECT s.id AS setup_id, u.id, u.tenant_id, u.name, u.email, u.role, e.id AS event_id
      FROM user_password_setup_tokens s
      JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
      JOIN tenants t ON t.id = u.tenant_id AND t.kind = 'couple' AND t.is_active
      JOIN orders o ON o.tenant_id = t.id AND o.status = 'paid' AND o.order_type = 'new_purchase'
      JOIN events e ON e.id = o.event_id AND e.tenant_id = t.id
      WHERE s.token_hash = ${hash(token)} AND s.used_at IS NULL AND s.expires_at > NOW()
        AND u.password_hash = s.initial_password_hash AND u.role = 'client' AND u.is_active
      FOR UPDATE OF s, u`;
    if (rows.length !== 1)
      throw new StudioError(410, 'Token kedaluwarsa atau sudah digunakan', 'TOKEN_EXPIRED_OR_USED');
    const { setup_id, id, tenant_id, event_id, role, email, name } = rows[0];
    const password_hash = await bcrypt.hash(password, 10);
    await tx.user.update({ where: { id, tenant_id }, data: { password_hash } });
    await tx.userPasswordSetupToken.update({
      where: { id: setup_id, user_id: id, tenant_id },
      data: { used_at: new Date() },
    });
    const access_token = jwt.sign({ sub: id, tenant_id, role, email, name }, secret, {
      expiresIn: '15m',
    });
    return { access_token, tenant_id, event_id, redirect_path: '/login' };
  });
}

async function requireOwner(tx: Prisma.TransactionClient, user: AuthUser, event_id: string) {
  const { tenant_id } = user;
  const owner = await tx.user.findFirst({
    where: {
      id: user.id,
      tenant_id,
      is_active: true,
      role: 'client',
      tenant: { kind: 'couple', is_active: true },
    },
    select: { id: true },
  });
  if (!owner || user.role !== 'client') throw new StudioError(403, 'Akses ditolak');
  const [event] = await tx.$queryRaw<{ owned: boolean }[]>`
    SELECT tenant_id = ${tenant_id}::uuid AS owned FROM events WHERE id = ${event_id}::uuid`;
  if (!event) throw new StudioError(404, 'Acara tidak ditemukan');
  if (!event.owned) throw new StudioError(403, 'Akses ditolak');
}

export async function quote(
  db: PrismaClient,
  user: AuthUser,
  event_id: string,
  tier: InvitationTier
) {
  return db.$transaction(async (tx) => {
    await requireOwner(tx, user, event_id);
    return upgradeQuote(tx, user.tenant_id, event_id, tier);
  });
}

export async function upgrade(
  db: PrismaClient,
  gateway: PaymentGatewayAdapter | undefined,
  user: AuthUser,
  event_id: string,
  tier: InvitationTier,
  idempotency_key: string
) {
  const { tenant_id } = user;
  const order = await db.$transaction(async (tx) => {
    await requireOwner(tx, user, event_id);
    if (!gateway) return;
    const existing = await lockKey(tx, idempotency_key);
    if (existing) {
      if (
        existing.order_type !== 'upgrade' ||
        existing.event_id !== event_id ||
        existing.tenant_id !== tenant_id ||
        existing.tier !== tier ||
        existing.payment_gateway !== 'dev_mock'
      )
        throw new StudioError(409, 'Kunci sudah digunakan');
      return existing;
    }
    const { amount_due } = await upgradeQuote(tx, tenant_id, event_id, tier);
    const data = {
      tenant_id,
      event_id,
      tier,
      amount_due,
      order_type: 'upgrade',
      payment_gateway: 'dev_mock',
    } as const;
    const pending = await tx.order.findFirst({
      where: { ...data, status: 'pending', created_at: { gt: new Date(Date.now() - DAY) } },
    });
    if (!pending) return tx.order.create({ data: { ...data, idempotency_key } });
    // A second key must still replay this order after it leaves the pending state.
    const reused = await tx.$executeRaw`
      UPDATE orders SET raw_webhook_payload = jsonb_set(
        COALESCE(raw_webhook_payload,'{}'), '{aliases}',
        COALESCE(raw_webhook_payload->'aliases','[]') || jsonb_build_array(${hash(idempotency_key)}::text)
      ), updated_at = NOW()
      WHERE id = ${pending.id}::uuid AND tenant_id = ${tenant_id}::uuid AND status = 'pending'`;
    if (!reused) return tx.order.create({ data: { ...data, idempotency_key } });
    return pending;
  });
  if (!gateway || !order) throw new StudioError(503, 'Pembayaran belum tersedia');
  const { id: order_id, amount_due, currency } = order;
  const { payment_url } = gateway.createCheckout({ order_id, amount_due });
  return {
    order_id,
    amount_due,
    currency,
    payment_url,
    expires_at: new Date(order.created_at.getTime() + DAY),
  };
}
