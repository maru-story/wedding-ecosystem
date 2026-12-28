import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import type { InvitationTier, PrismaClient, Prisma, User } from '@wedding/db';
import { ErrorCode, type AuthUser } from '@wedding/shared';
import { applyTwoPhaseSortOrders } from '../../repositories/cms.repository';
import {
  DesignTokensV1Schema,
  EDITORIAL_SECTION_TYPES,
  invitation,
  isEditorialSectionType,
} from './design';
import type { PaymentGatewayAdapter } from './gateway';
import { DAY, StudioError, hash, lockKey, upgradeQuote } from './orders';

const READ_ONLY_ENTITLEMENT_KEYS = new Set([
  'tier',
  'watermark_enabled',
  'active_until',
  'max_guests',
  'max_scanner_devices',
  'max_gallery_photos',
  'config',
]);

const DESIGN_CONFIG_SELECT = {
  tier: true,
  watermark_enabled: true,
  active_until: true,
  max_guests: true,
  max_gallery_photos: true,
  max_scanner_devices: true,
  active_sections: true,
} as const;

const DESIGN_SELECT = {
  id: true,
  event_id: true,
  schema_version: true,
  art_direction: true,
  tokens: true,
  source_quiz_session_id: true,
  updated_at: true,
} as const;

const strictDesignTokensSchema = DesignTokensV1Schema.strict().refine(
  (tokens) => new Set(tokens.sections_order).size === tokens.sections_order.length,
  'Duplikat seksi pada sections_order tidak diizinkan'
);

const updateDesignBodySchema = z.object({ tokens: strictDesignTokensSchema }).strict();

export const reorderCoupleSectionsSchema = z
  .object({
    section_ids: z
      .array(z.string().uuid())
      .min(1)
      .max(EDITORIAL_SECTION_TYPES.length)
      .refine((ids) => new Set(ids).size === ids.length, 'Duplikat ID seksi tidak diizinkan'),
  })
  .strict();

export const updateCoupleSectionSchema = z
  .object({
    content: z.record(z.unknown()).optional(),
    is_active: z.boolean().optional(),
  })
  .strict()
  .refine(
    (body) => body.content !== undefined || body.is_active !== undefined,
    'Minimal satu field harus diisi'
  );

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

async function requireOwner(
  tx: Prisma.TransactionClient,
  user: AuthUser,
  event_id: string,
  lockEvent = false
) {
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
  if (lockEvent) {
    await tx.$queryRaw`
      SELECT id FROM events WHERE id = ${event_id}::uuid AND tenant_id = ${tenant_id}::uuid FOR UPDATE`;
  }
}

function assertNoReadOnlyEntitlementKeys(rawBody: unknown) {
  if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) return;
  const attempted = Object.keys(rawBody).some((key) => READ_ONLY_ENTITLEMENT_KEYS.has(key));
  if (attempted) {
    throw new StudioError(
      403,
      'Pengaturan paket dan watermark hanya dapat diubah melalui upgrade',
      'READ_ONLY_ENTITLEMENT'
    );
  }
}

async function syncCoupleSectionMetadata(
  tx: Prisma.TransactionClient,
  tenant_id: string,
  event_id: string,
  orderedEditorial: Array<{ section_type: string; is_active: boolean }>
) {
  const activeSections = orderedEditorial.filter((s) => s.is_active).map((s) => s.section_type);
  await tx.eventConfig.updateMany({
    where: { event_id },
    data: { active_sections: activeSections },
  });

  const design = await tx.invitationDesign.findFirst({
    where: { event_id, tenant_id },
    select: { id: true, tokens: true },
  });
  if (
    !design ||
    typeof design.tokens !== 'object' ||
    design.tokens === null ||
    Array.isArray(design.tokens)
  ) {
    return;
  }
  await tx.invitationDesign.updateMany({
    where: { id: design.id, tenant_id },
    data: {
      tokens: {
        ...design.tokens,
        sections_order: orderedEditorial.map((s) => s.section_type),
      },
    },
  });
}

export async function listCoupleSections(db: PrismaClient, user: AuthUser, event_id: string) {
  return db.$transaction(async (tx) => {
    await requireOwner(tx, user, event_id);
    const data = await tx.invitationSection.findMany({
      where: { event_id, section_type: { in: [...EDITORIAL_SECTION_TYPES] } },
      orderBy: { sort_order: 'asc' },
    });
    return { data };
  });
}

export async function reorderCoupleSections(
  db: PrismaClient,
  user: AuthUser,
  event_id: string,
  section_ids: string[]
) {
  return db.$transaction(async (tx) => {
    await requireOwner(tx, user, event_id, true);
    const all = await tx.invitationSection.findMany({
      where: { event_id },
      orderBy: { sort_order: 'asc' },
    });
    const editorial = all.filter((s) => isEditorialSectionType(s.section_type));
    const nonEditorial = all.filter((s) => !isEditorialSectionType(s.section_type));
    const nonEditorialIds = new Set(nonEditorial.map((s) => s.id));
    if (section_ids.some((id) => nonEditorialIds.has(id))) {
      throw new StudioError(403, 'Seksi non-editorial tidak diizinkan', 'FORBIDDEN_SECTION_TYPE');
    }
    const editorialById = new Map(editorial.map((s) => [s.id, s]));
    if (
      section_ids.length !== editorial.length ||
      section_ids.some((id) => !editorialById.has(id))
    ) {
      throw new StudioError(
        400,
        'Daftar seksi tidak sesuai dengan seksi acara',
        'INVALID_SECTION_ORDER'
      );
    }
    const reordered = section_ids.map((id) => editorialById.get(id)!);
    const updates = [...reordered, ...nonEditorial].map((section, idx) => ({
      id: section.id,
      sort_order: idx + 1,
    }));
    await applyTwoPhaseSortOrders(tx, updates, event_id);
    await syncCoupleSectionMetadata(tx, user.tenant_id, event_id, reordered);

    const data = await tx.invitationSection.findMany({
      where: { event_id, section_type: { in: [...EDITORIAL_SECTION_TYPES] } },
      orderBy: { sort_order: 'asc' },
    });
    return { data };
  });
}

export async function moveCoupleSection(
  db: PrismaClient,
  tenant_id: string,
  event_id: string,
  section_id: string,
  position: number
) {
  return db.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM events WHERE id = ${event_id}::uuid AND tenant_id = ${tenant_id}::uuid FOR UPDATE`;
    if (!locked) return { status: 'not_found' as const };

    const all = await tx.invitationSection.findMany({
      where: { event_id },
      orderBy: { sort_order: 'asc' },
    });
    const target = all.find((s) => s.id === section_id);
    if (!target) return { status: 'not_found' as const };
    if (!isEditorialSectionType(target.section_type)) return { status: 'forbidden' as const };

    const editorial = all.filter((s) => isEditorialSectionType(s.section_type));
    const nonEditorial = all.filter((s) => !isEditorialSectionType(s.section_type));
    if (position < 1 || position > editorial.length) return { status: 'invalid_position' as const };

    const reordered = editorial.filter((s) => s.id !== section_id);
    reordered.splice(position - 1, 0, target);
    const updates = [...reordered, ...nonEditorial].map((section, idx) => ({
      id: section.id,
      sort_order: idx + 1,
    }));
    await applyTwoPhaseSortOrders(tx, updates, event_id);
    await syncCoupleSectionMetadata(tx, tenant_id, event_id, reordered);

    const section = await tx.invitationSection.findFirstOrThrow({
      where: { id: section_id, event_id },
    });
    return { status: 'ok' as const, section };
  });
}

export async function toggleCoupleSection(
  db: PrismaClient,
  tenant_id: string,
  event_id: string,
  section_id: string,
  is_active: boolean
) {
  return db.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM events WHERE id = ${event_id}::uuid AND tenant_id = ${tenant_id}::uuid FOR UPDATE`;
    if (!locked) return { status: 'not_found' as const };

    const existing = await tx.invitationSection.findFirst({ where: { id: section_id, event_id } });
    if (!existing) return { status: 'not_found' as const };
    if (!isEditorialSectionType(existing.section_type)) return { status: 'forbidden' as const };

    await tx.invitationSection.updateMany({
      where: { id: section_id, event_id },
      data: { is_active },
    });
    const editorial = await tx.invitationSection.findMany({
      where: { event_id, section_type: { in: [...EDITORIAL_SECTION_TYPES] } },
      orderBy: { sort_order: 'asc' },
      select: { section_type: true, is_active: true },
    });
    await tx.eventConfig.updateMany({
      where: { event_id },
      data: { active_sections: editorial.filter((s) => s.is_active).map((s) => s.section_type) },
    });
    const section = await tx.invitationSection.findFirstOrThrow({
      where: { id: section_id, event_id },
    });
    return { status: 'ok' as const, section };
  });
}

export async function updateCoupleSection(
  db: PrismaClient,
  user: AuthUser,
  event_id: string,
  section_id: string,
  input: { content?: Record<string, unknown>; is_active?: boolean }
) {
  return db.$transaction(async (tx) => {
    await requireOwner(tx, user, event_id, true);
    const section = await tx.invitationSection.findFirst({
      where: { id: section_id, event_id },
    });
    if (!section) throw new StudioError(404, 'Seksi tidak ditemukan');
    if (!isEditorialSectionType(section.section_type)) {
      throw new StudioError(403, 'Seksi non-editorial tidak diizinkan', 'FORBIDDEN_SECTION_TYPE');
    }
    const data: Prisma.InvitationSectionUpdateManyMutationInput = {};
    if (input.content !== undefined) {
      data.content = input.content as Prisma.InputJsonValue;
    }
    if (input.is_active !== undefined) {
      data.is_active = input.is_active;
    }
    await tx.invitationSection.updateMany({
      where: { id: section_id, event_id },
      data,
    });
    if (input.is_active !== undefined) {
      const active = await tx.invitationSection.findMany({
        where: { event_id, is_active: true, section_type: { in: [...EDITORIAL_SECTION_TYPES] } },
        orderBy: { sort_order: 'asc' },
        select: { section_type: true },
      });
      await tx.eventConfig.updateMany({
        where: { event_id },
        data: { active_sections: active.map((s) => s.section_type) },
      });
    }
    return tx.invitationSection.findFirstOrThrow({ where: { id: section_id, event_id } });
  });
}

export async function getCoupleDesign(db: PrismaClient, user: AuthUser, event_id: string) {
  return db.$transaction(async (tx) => {
    await requireOwner(tx, user, event_id);
    const [design, config] = await Promise.all([
      tx.invitationDesign.findFirst({
        where: { event_id, tenant_id: user.tenant_id },
        select: DESIGN_SELECT,
      }),
      tx.eventConfig.findUnique({
        where: { event_id },
        select: DESIGN_CONFIG_SELECT,
      }),
    ]);
    if (!design || !config) throw new StudioError(404, 'Desain acara tidak ditemukan');
    return { design, config };
  });
}

export async function updateCoupleDesign(
  db: PrismaClient,
  user: AuthUser,
  event_id: string,
  rawBody: unknown
) {
  return db.$transaction(async (tx) => {
    await requireOwner(tx, user, event_id, true);
    assertNoReadOnlyEntitlementKeys(rawBody);
    const parsed = updateDesignBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new StudioError(
        400,
        parsed.error.issues[0]?.message || 'Desain tidak valid',
        ErrorCode.VALIDATION_FAILED
      );
    }
    const { tokens } = parsed.data;
    const [existingDesign, existingConfig, provisionedEditorial] = await Promise.all([
      tx.invitationDesign.findFirst({
        where: { event_id, tenant_id: user.tenant_id },
        select: { id: true },
      }),
      tx.eventConfig.findUnique({
        where: { event_id },
        select: { theme_config: true },
      }),
      tx.invitationSection.findMany({
        where: { event_id, section_type: { in: [...EDITORIAL_SECTION_TYPES] } },
        orderBy: { sort_order: 'asc' },
        select: { section_type: true },
      }),
    ]);
    if (!existingDesign || !existingConfig) {
      throw new StudioError(404, 'Desain acara tidak ditemukan');
    }
    const expectedOrder = provisionedEditorial.map((s) => s.section_type);
    const matchesProvisionedOrder =
      tokens.sections_order.length === expectedOrder.length &&
      tokens.sections_order.every((section, idx) => section === expectedOrder[idx]);
    if (!matchesProvisionedOrder) {
      throw new StudioError(
        400,
        'Urutan seksi desain harus sesuai dengan seksi acara; gunakan PATCH /sections/reorder untuk mengubah urutan',
        ErrorCode.VALIDATION_FAILED
      );
    }
    await tx.invitationDesign.updateMany({
      where: { id: existingDesign.id, tenant_id: user.tenant_id },
      data: {
        tokens,
        art_direction: tokens.art_direction,
        schema_version: tokens.schema_version,
      },
    });
    const baseTheme =
      typeof existingConfig.theme_config === 'object' &&
      existingConfig.theme_config !== null &&
      !Array.isArray(existingConfig.theme_config)
        ? existingConfig.theme_config
        : {};
    await tx.eventConfig.updateMany({
      where: { event_id },
      data: { theme_config: { ...baseTheme, invitation: invitation(tokens) } },
    });
    const [design, config] = await Promise.all([
      tx.invitationDesign.findFirstOrThrow({
        where: { id: existingDesign.id, tenant_id: user.tenant_id },
        select: DESIGN_SELECT,
      }),
      tx.eventConfig.findUniqueOrThrow({
        where: { event_id },
        select: DESIGN_CONFIG_SELECT,
      }),
    ]);
    return { design, config };
  });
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
