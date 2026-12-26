import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '@prisma/client';

const SAFE_LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres']);
const BLOCKED_CLOUD_HOST_SUFFIXES = [
  '.supabase.co',
  '.supabase.com',
  '.render.com',
  '.neon.tech',
  '.amazonaws.com',
];
const SAFE_DB_NAME_PATTERN = /(test|local|dev|ephemeral|wedding_digital_saas)/i;
const SIX_DIGIT_PIN_REGEX = /^\d{6}$/;
const SCRYPT_KEY_LENGTH = 32;
const DAY_MS = 24 * 60 * 60 * 1000;

export const TIER_PRICES_IDR = {
  lite: 99_000,
  editorial: 229_000,
  signature: 349_000,
} as const;

export interface SafeSeedEnvOptions {
  nodeEnv?: string;
  databaseUrl?: string;
  allowNonLocalTestDb?: boolean;
}

export interface SeedPrismaClient {
  tenant: {
    upsert(args: Prisma.TenantUpsertArgs): Promise<unknown>;
    deleteMany(args?: Prisma.TenantDeleteManyArgs): Promise<{ count: number }>;
  };
  event: {
    upsert(args: Prisma.EventUpsertArgs): Promise<unknown>;
    deleteMany(args?: Prisma.EventDeleteManyArgs): Promise<{ count: number }>;
  };
  eventConfig: {
    upsert(args: Prisma.EventConfigUpsertArgs): Promise<unknown>;
    deleteMany(args?: Prisma.EventConfigDeleteManyArgs): Promise<{ count: number }>;
  };
  quizSession: {
    upsert(args: Prisma.QuizSessionUpsertArgs): Promise<unknown>;
    deleteMany(args?: Prisma.QuizSessionDeleteManyArgs): Promise<{ count: number }>;
  };
  order: {
    upsert(args: Prisma.OrderUpsertArgs): Promise<unknown>;
    deleteMany(args?: Prisma.OrderDeleteManyArgs): Promise<{ count: number }>;
  };
  invitationDesign: {
    upsert(args: Prisma.InvitationDesignUpsertArgs): Promise<unknown>;
    deleteMany(args?: Prisma.InvitationDesignDeleteManyArgs): Promise<{ count: number }>;
  };
  scannerAccess: {
    upsert(args: Prisma.ScannerAccessUpsertArgs): Promise<unknown>;
    deleteMany(args?: Prisma.ScannerAccessDeleteManyArgs): Promise<{ count: number }>;
  };
}

export interface SeedTenantIsolationResult {
  counts: {
    tenants: number;
    events: number;
    eventConfigs: number;
    quizSessions: number;
    orders: number;
    invitationDesigns: number;
    scannerAccesses: number;
  };
}

/**
 * Production safety guard for deterministic test seeding and fixture cleanup.
 * Never logs or echoes credentials from the database URL.
 */
export function assertSafeSeedEnvironment(options: SafeSeedEnvOptions = {}): void {
  const nodeEnv = (options.nodeEnv ?? process.env.NODE_ENV ?? '').toLowerCase();
  if (nodeEnv === 'production') {
    throw new Error('Refusing to run tenant isolation seed in production (NODE_ENV=production).');
  }

  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL ?? '';
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required to run tenant isolation seed.');
  }

  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL must be a valid PostgreSQL URL.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('DATABASE_URL must use postgres:// or postgresql:// protocol.');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (BLOCKED_CLOUD_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    throw new Error(`Refusing to seed managed cloud production host "${hostname}".`);
  }

  if (!options.allowNonLocalTestDb && !SAFE_LOCAL_HOSTS.has(hostname)) {
    throw new Error(
      `Refusing to seed non-local host "${hostname}" without allowNonLocalTestDb=true.`
    );
  }

  const dbName = parsed.pathname.replace(/^\/+/, '');
  if (!options.allowNonLocalTestDb && !SAFE_DB_NAME_PATTERN.test(dbName)) {
    throw new Error(
      `Refusing to seed database "${dbName}": name must indicate a local, dev, or test database.`
    );
  }
}

/**
 * Hashes a 6-digit scanner PIN using Node built-in scryptSync.
 * Format: scrypt$<32-char-hex-salt>$<64-char-hex-derived-key>
 */
export function hashScannerPin(pin: string, deterministicSaltHex?: string): string {
  if (!SIX_DIGIT_PIN_REGEX.test(pin)) {
    throw new Error('Scanner PIN must be exactly a 6-digit numeric string.');
  }
  const saltHex = deterministicSaltHex ?? randomBytes(16).toString('hex');
  const derived = scryptSync(pin, saltHex, SCRYPT_KEY_LENGTH).toString('hex');
  return `scrypt$${saltHex}$${derived}`;
}

/**
 * Verifies a 6-digit scanner PIN against a stored scrypt hash in constant time.
 */
export function verifyScannerPin(pin: string, pinHash: string): boolean {
  if (!SIX_DIGIT_PIN_REGEX.test(pin)) {
    return false;
  }
  const parts = pinHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, saltHex, storedHex] = parts;
  if (!saltHex || storedHex.length !== SCRYPT_KEY_LENGTH * 2) {
    return false;
  }
  const derived = scryptSync(pin, saltHex, SCRYPT_KEY_LENGTH);
  const stored = Buffer.from(storedHex, 'hex');
  if (derived.length !== stored.length) {
    return false;
  }
  return timingSafeEqual(derived, stored);
}

/**
 * Calculates server-side tier upgrade difference from paid order ledger total.
 * Clamps result at >= 0 so overpayment never yields negative charge.
 */
export function calculateUpgradeDiff(targetTierPrice: number, paidOrdersTotal: number): number {
  if (!Number.isInteger(targetTierPrice) || targetTierPrice < 0) {
    throw new Error('targetTierPrice must be a non-negative integer.');
  }
  if (!Number.isInteger(paidOrdersTotal) || paidOrdersTotal < 0) {
    throw new Error('paidOrdersTotal must be a non-negative integer.');
  }
  return Math.max(0, targetTierPrice - paidOrdersTotal);
}

function buildEditorialTokens(
  artDirection: 'editorial_magazine' | 'modern_gallery',
  tagline: string
) {
  return {
    schema_version: '1.0.0' as const,
    art_direction: artDirection,
    visual_pacing: 'quiet_timeless' as const,
    event_format: 'intimate_modern' as const,
    locale: 'id' as const,
    palette: {
      source: 'preset' as const,
      background: '#FAF7F2',
      surface: '#ECE6DC',
      primary: '#2C2520',
      accent: '#8C5A3C',
      text_primary: '#1C1917',
      text_muted: '#57534E',
      contrast: {
        text_on_background: 16.37,
        text_on_surface: 14.09,
        accent_on_background: 5.39,
        wcag_level: 'AAA' as const,
      },
    },
    typography: {
      preset_id: 'editorial_serif_sans',
      heading_family: 'Cormorant Garamond',
      body_family: 'Plus Jakarta Sans',
    },
    motion: {
      duration_ms: 320,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      intensity: 'subtle' as const,
      reduced_motion_fallback: 'fade' as const,
    },
    copy: {
      tagline,
      cover_eyebrow: 'The Wedding Celebration',
      opening_note:
        'Dengan penuh rasa syukur, kami mengundang Anda untuk merayakan hari bahagia kami.',
      story_intro: 'Berawal dari percakapan sederhana hingga melangkah bersama menuju babak baru.',
      closing_note: 'Kehadiran dan doa restu Anda merupakan kehormatan terbesar bagi kami.',
      couple_song_hint: null,
    },
    sections_order: [
      'cover',
      'bride_groom',
      'story',
      'akad_resepsi',
      'gallery',
      'rsvp',
      'gift',
      'messages',
      'closing',
    ],
  };
}

const ANCHOR_DATE = new Date('2026-12-26T00:00:00.000Z');
const QUIZ_EXPIRES_AT = new Date(ANCHOR_DATE.getTime() + 14 * DAY_MS);
const COUPLE_A_EVENT_DATE = new Date('2027-03-20T00:00:00.000Z');
const COUPLE_B_EVENT_DATE = new Date('2027-04-10T00:00:00.000Z');

const COUPLE_A_PIN_SALT_HEX = Buffer.from('mar6-couple-a-v1', 'utf8').toString('hex');
const COUPLE_B_PIN_SALT_HEX = Buffer.from('mar6-couple-b-v1', 'utf8').toString('hex');
const COUPLE_A_RAW_PIN = '482913';
const COUPLE_B_RAW_PIN = '739104';

const COUPLE_A_TOKENS = buildEditorialTokens(
  'editorial_magazine',
  'Dua jiwa, satu cerita editorial yang abadi.'
);
const COUPLE_B_TOKENS = buildEditorialTokens(
  'modern_gallery',
  'Ruang galeri tenang untuk merayakan kebersamaan.'
);

export const TENANT_ISOLATION_FIXTURES = {
  legacyWo: {
    tenant: {
      id: '10000000-0000-4000-8000-000000000001',
      name: 'MAR-6 Legacy WO Client',
      slug: 'mar6-legacy-wo',
      plan_type: 'premium' as const,
      kind: null,
    },
    event: {
      id: '20000000-0000-4000-8000-000000000001',
      slug: 'mar6-legacy-wo-event',
      bride_name: 'Nadia',
      groom_name: 'Dimas',
      event_date: new Date('2027-02-14T00:00:00.000Z'),
    },
    eventConfig: {
      id: '30000000-0000-4000-8000-000000000001',
      tier: null,
      watermark_enabled: false,
      active_until: null,
    },
  },
  agencyWo: {
    tenant: {
      id: '10000000-0000-4000-8000-000000000002',
      name: 'MAR-6 Agency WO Partner',
      slug: 'mar6-agency-wo',
      plan_type: 'enterprise' as const,
      kind: 'agency' as const,
    },
    event: {
      id: '20000000-0000-4000-8000-000000000002',
      slug: 'mar6-agency-wo-event',
      bride_name: 'Putri',
      groom_name: 'Bagas',
      event_date: new Date('2027-02-28T00:00:00.000Z'),
    },
    eventConfig: {
      id: '30000000-0000-4000-8000-000000000002',
      tier: null,
      watermark_enabled: false,
      active_until: null,
    },
  },
  coupleA: {
    tenant: {
      id: '10000000-0000-4000-8000-000000000003',
      name: 'MAR-6 Couple A (Rara & Reza)',
      slug: 'mar6-couple-a',
      plan_type: 'basic' as const,
      kind: 'couple' as const,
    },
    event: {
      id: '20000000-0000-4000-8000-000000000003',
      slug: 'mar6-couple-a-event',
      bride_name: 'Rara',
      groom_name: 'Reza',
      event_date: COUPLE_A_EVENT_DATE,
    },
    eventConfig: {
      id: '30000000-0000-4000-8000-000000000003',
      tier: 'editorial' as const,
      watermark_enabled: false,
      active_until: new Date('2027-06-20T23:59:59.000Z'),
    },
    designTokens: COUPLE_A_TOKENS,
    convertedQuizSession: {
      id: '40000000-0000-4000-8000-000000000003',
      status: 'converted' as const,
      expires_at: QUIZ_EXPIRES_AT,
      converted_at: ANCHOR_DATE,
    },
    orders: {
      paidLite: {
        id: '50000000-0000-4000-8000-000000000001',
        idempotency_key: 'mar6-couple-a-lite-paid',
        status: 'paid' as const,
        order_type: 'new_purchase' as const,
        tier: 'lite' as const,
        amount_due: TIER_PRICES_IDR.lite,
      },
      paidEditorialUpgrade: {
        id: '50000000-0000-4000-8000-000000000002',
        idempotency_key: 'mar6-couple-a-editorial-upgrade-paid',
        status: 'paid' as const,
        order_type: 'upgrade' as const,
        tier: 'editorial' as const,
        amount_due: 130_000,
      },
      pendingSignatureUpgrade: {
        id: '50000000-0000-4000-8000-000000000003',
        idempotency_key: 'mar6-couple-a-signature-upgrade-pending',
        status: 'pending' as const,
        order_type: 'upgrade' as const,
        tier: 'signature' as const,
        amount_due: 120_000,
      },
      failedSignatureUpgrade: {
        id: '50000000-0000-4000-8000-000000000004',
        idempotency_key: 'mar6-couple-a-signature-upgrade-failed',
        status: 'failed' as const,
        order_type: 'upgrade' as const,
        tier: 'signature' as const,
        amount_due: 120_000,
      },
    },
    invitationDesign: {
      id: '60000000-0000-4000-8000-000000000003',
      schema_version: '1.0.0' as const,
      art_direction: 'editorial_magazine' as const,
    },
    scannerAccess: {
      id: '70000000-0000-4000-8000-000000000003',
      accessCode: 'scn_couple_a_001',
      rawPinForTestVerification: COUPLE_A_RAW_PIN,
      pin_hash: hashScannerPin(COUPLE_A_RAW_PIN, COUPLE_A_PIN_SALT_HEX),
      valid_from: new Date(COUPLE_A_EVENT_DATE.getTime() - 7 * DAY_MS),
      valid_until: new Date(COUPLE_A_EVENT_DATE.getTime() + 1 * DAY_MS),
      is_simulation_enabled: true,
    },
  },
  coupleB: {
    tenant: {
      id: '10000000-0000-4000-8000-000000000004',
      name: 'MAR-6 Couple B (Alya & Fajar)',
      slug: 'mar6-couple-b',
      plan_type: 'basic' as const,
      kind: 'couple' as const,
    },
    event: {
      id: '20000000-0000-4000-8000-000000000004',
      slug: 'mar6-couple-b-event',
      bride_name: 'Alya',
      groom_name: 'Fajar',
      event_date: COUPLE_B_EVENT_DATE,
    },
    eventConfig: {
      id: '30000000-0000-4000-8000-000000000004',
      tier: 'lite' as const,
      watermark_enabled: true,
      active_until: new Date('2027-05-10T23:59:59.000Z'),
    },
    designTokens: COUPLE_B_TOKENS,
    convertedQuizSession: {
      id: '40000000-0000-4000-8000-000000000004',
      status: 'converted' as const,
      expires_at: QUIZ_EXPIRES_AT,
      converted_at: ANCHOR_DATE,
    },
    order: {
      id: '50000000-0000-4000-8000-000000000006',
      idempotency_key: 'mar6-couple-b-lite-paid',
      status: 'paid' as const,
      order_type: 'new_purchase' as const,
      tier: 'lite' as const,
      amount_due: TIER_PRICES_IDR.lite,
    },
    invitationDesign: {
      id: '60000000-0000-4000-8000-000000000004',
      schema_version: '1.0.0' as const,
      art_direction: 'modern_gallery' as const,
    },
    scannerAccess: {
      id: '70000000-0000-4000-8000-000000000004',
      accessCode: 'scn_couple_b_001',
      rawPinForTestVerification: COUPLE_B_RAW_PIN,
      pin_hash: hashScannerPin(COUPLE_B_RAW_PIN, COUPLE_B_PIN_SALT_HEX),
      valid_from: new Date(COUPLE_B_EVENT_DATE.getTime() - 7 * DAY_MS),
      valid_until: new Date(COUPLE_B_EVENT_DATE.getTime() + 1 * DAY_MS),
      is_simulation_enabled: false,
    },
  },
  prePayQuizSession: {
    id: '40000000-0000-4000-8000-000000000099',
    status: 'generated' as const,
    expires_at: QUIZ_EXPIRES_AT,
  },
  prePayOrder: {
    id: '50000000-0000-4000-8000-000000000005',
    idempotency_key: 'mar6-prepay-orphan-order-pending',
    status: 'pending' as const,
    order_type: 'new_purchase' as const,
    tier: 'lite' as const,
    amount_due: TIER_PRICES_IDR.lite,
  },
  allIds: {
    tenants: [
      '10000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000003',
      '10000000-0000-4000-8000-000000000004',
    ],
    events: [
      '20000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002',
      '20000000-0000-4000-8000-000000000003',
      '20000000-0000-4000-8000-000000000004',
    ],
    eventConfigs: [
      '30000000-0000-4000-8000-000000000001',
      '30000000-0000-4000-8000-000000000002',
      '30000000-0000-4000-8000-000000000003',
      '30000000-0000-4000-8000-000000000004',
    ],
    quizSessions: [
      '40000000-0000-4000-8000-000000000003',
      '40000000-0000-4000-8000-000000000004',
      '40000000-0000-4000-8000-000000000099',
    ],
    orders: [
      '50000000-0000-4000-8000-000000000001',
      '50000000-0000-4000-8000-000000000002',
      '50000000-0000-4000-8000-000000000003',
      '50000000-0000-4000-8000-000000000004',
      '50000000-0000-4000-8000-000000000005',
      '50000000-0000-4000-8000-000000000006',
    ],
    invitationDesigns: [
      '60000000-0000-4000-8000-000000000003',
      '60000000-0000-4000-8000-000000000004',
    ],
    scannerAccesses: [
      '70000000-0000-4000-8000-000000000003',
      '70000000-0000-4000-8000-000000000004',
    ],
  },
} as const;

async function upsertTenantBundle(
  prisma: SeedPrismaClient,
  bundle: {
    tenant: {
      id: string;
      name: string;
      slug: string;
      plan_type: 'basic' | 'premium' | 'enterprise';
      kind: 'agency' | 'couple' | null;
    };
    event: {
      id: string;
      slug: string;
      bride_name: string;
      groom_name: string;
      event_date: Date;
    };
    eventConfig: {
      id: string;
      tier: 'lite' | 'editorial' | 'signature' | null;
      watermark_enabled: boolean;
      active_until: Date | null;
    };
  }
): Promise<void> {
  await prisma.tenant.upsert({
    where: { id: bundle.tenant.id },
    create: { ...bundle.tenant, is_active: true },
    update: { name: bundle.tenant.name, plan_type: bundle.tenant.plan_type, kind: bundle.tenant.kind },
  });

  await prisma.event.upsert({
    where: { id: bundle.event.id },
    create: {
      ...bundle.event,
      tenant_id: bundle.tenant.id,
      venue_name: 'Ballroom Jakarta',
      venue_address: 'Jl. Sudirman No. 1, Jakarta',
      venue_maps_url: 'https://maps.google.com/?q=Jakarta',
      akad_start: '08:00',
      akad_end: '10:00',
      resepsi_start: '11:00',
      resepsi_end: '14:00',
      status: 'published',
    },
    update: {
      bride_name: bundle.event.bride_name,
      groom_name: bundle.event.groom_name,
      event_date: bundle.event.event_date,
    },
  });

  await prisma.eventConfig.upsert({
    where: { id: bundle.eventConfig.id },
    create: {
      id: bundle.eventConfig.id,
      event_id: bundle.event.id,
      theme_config: {},
      active_sections: [],
      tier: bundle.eventConfig.tier,
      watermark_enabled: bundle.eventConfig.watermark_enabled,
      active_until: bundle.eventConfig.active_until,
    },
    update: {
      tier: bundle.eventConfig.tier,
      watermark_enabled: bundle.eventConfig.watermark_enabled,
      active_until: bundle.eventConfig.active_until,
    },
  });
}

function toJsonValue(tokens: ReturnType<typeof buildEditorialTokens>): Prisma.InputJsonObject {
  return {
    ...tokens,
    palette: { ...tokens.palette, contrast: { ...tokens.palette.contrast } },
    typography: { ...tokens.typography },
    motion: { ...tokens.motion },
    copy: { ...tokens.copy },
    sections_order: [...tokens.sections_order],
  };
}

async function upsertCoupleEditorialFixtures(
  prisma: SeedPrismaClient,
  couple: typeof TENANT_ISOLATION_FIXTURES.coupleA | typeof TENANT_ISOLATION_FIXTURES.coupleB
): Promise<void> {
  const tokensJson = toJsonValue(couple.designTokens);

  await prisma.quizSession.upsert({
    where: { id: couple.convertedQuizSession.id },
    create: {
      id: couple.convertedQuizSession.id,
      status: couple.convertedQuizSession.status,
      market_code: 'ID',
      locale: 'id',
      schema_version: '1.0.0',
      art_direction: couple.designTokens.art_direction,
      visual_pacing: couple.designTokens.visual_pacing,
      event_format: couple.designTokens.event_format,
      tagline: couple.designTokens.copy.tagline,
      design_tokens: tokensJson,
      tenant_id: couple.tenant.id,
      event_id: couple.event.id,
      expires_at: couple.convertedQuizSession.expires_at,
      converted_at: couple.convertedQuizSession.converted_at,
    },
    update: {
      status: couple.convertedQuizSession.status,
      design_tokens: tokensJson,
      tenant_id: couple.tenant.id,
      event_id: couple.event.id,
      expires_at: couple.convertedQuizSession.expires_at,
    },
  });

  await prisma.invitationDesign.upsert({
    where: { id: couple.invitationDesign.id },
    create: {
      id: couple.invitationDesign.id,
      tenant_id: couple.tenant.id,
      event_id: couple.event.id,
      schema_version: couple.invitationDesign.schema_version,
      art_direction: couple.invitationDesign.art_direction,
      tokens: tokensJson,
      source_quiz_session_id: couple.convertedQuizSession.id,
    },
    update: {
      art_direction: couple.invitationDesign.art_direction,
      tokens: tokensJson,
    },
  });

  await prisma.scannerAccess.upsert({
    where: { id: couple.scannerAccess.id },
    create: {
      id: couple.scannerAccess.id,
      tenant_id: couple.tenant.id,
      event_id: couple.event.id,
      token: couple.scannerAccess.accessCode,
      pin_hash: couple.scannerAccess.pin_hash,
      valid_from: couple.scannerAccess.valid_from,
      valid_until: couple.scannerAccess.valid_until,
      is_simulation_enabled: couple.scannerAccess.is_simulation_enabled,
    },
    update: {
      pin_hash: couple.scannerAccess.pin_hash,
      valid_from: couple.scannerAccess.valid_from,
      valid_until: couple.scannerAccess.valid_until,
      is_simulation_enabled: couple.scannerAccess.is_simulation_enabled,
    },
  });
}

async function upsertFixtureOrders(prisma: SeedPrismaClient): Promise<void> {
  const F = TENANT_ISOLATION_FIXTURES;
  const orderSpecs: Array<{
    id: string;
    idempotency_key: string;
    status: 'pending' | 'paid' | 'failed';
    order_type: 'new_purchase' | 'upgrade';
    tier: 'lite' | 'editorial' | 'signature';
    amount_due: number;
    tenant_id: string | null;
    event_id: string | null;
    quiz_session_id: string | null;
  }> = [
    {
      ...F.coupleA.orders.paidLite,
      tenant_id: F.coupleA.tenant.id,
      event_id: F.coupleA.event.id,
      quiz_session_id: F.coupleA.convertedQuizSession.id,
    },
    {
      ...F.coupleA.orders.paidEditorialUpgrade,
      tenant_id: F.coupleA.tenant.id,
      event_id: F.coupleA.event.id,
      quiz_session_id: null,
    },
    {
      ...F.coupleA.orders.pendingSignatureUpgrade,
      tenant_id: F.coupleA.tenant.id,
      event_id: F.coupleA.event.id,
      quiz_session_id: null,
    },
    {
      ...F.coupleA.orders.failedSignatureUpgrade,
      tenant_id: F.coupleA.tenant.id,
      event_id: F.coupleA.event.id,
      quiz_session_id: null,
    },
    {
      ...F.prePayOrder,
      tenant_id: null,
      event_id: null,
      quiz_session_id: F.prePayQuizSession.id,
    },
    {
      ...F.coupleB.order,
      tenant_id: F.coupleB.tenant.id,
      event_id: F.coupleB.event.id,
      quiz_session_id: F.coupleB.convertedQuizSession.id,
    },
  ];

  for (const spec of orderSpecs) {
    const paidAt = spec.status === 'paid' ? ANCHOR_DATE : null;
    await prisma.order.upsert({
      where: { id: spec.id },
      create: {
        ...spec,
        currency: 'IDR',
        market_code: 'ID',
        locale: 'id',
        payment_gateway: 'doku',
        paid_at: paidAt,
      },
      update: {
        status: spec.status,
        amount_due: spec.amount_due,
        paid_at: paidAt,
      },
    });
  }
}

async function upsertPrePayQuizSession(prisma: SeedPrismaClient): Promise<void> {
  const F = TENANT_ISOLATION_FIXTURES;
  const orphanTokens = toJsonValue(F.coupleA.designTokens);
  await prisma.quizSession.upsert({
    where: { id: F.prePayQuizSession.id },
    create: {
      id: F.prePayQuizSession.id,
      status: F.prePayQuizSession.status,
      market_code: 'ID',
      locale: 'id',
      schema_version: '1.0.0',
      art_direction: 'editorial_magazine',
      visual_pacing: 'quiet_timeless',
      event_format: 'intimate_modern',
      design_tokens: orphanTokens,
      tenant_id: null,
      event_id: null,
      expires_at: F.prePayQuizSession.expires_at,
    },
    update: {
      status: F.prePayQuizSession.status,
      tenant_id: null,
      event_id: null,
      expires_at: F.prePayQuizSession.expires_at,
    },
  });
}

/**
 * Deterministically and idempotently seeds Couple vs Agency / Legacy WO fixtures.
 * Never mutates or deletes rows outside deterministic fixture UUIDs.
 */
export async function seedTenantIsolationFixtures(
  prisma: SeedPrismaClient,
  options?: SafeSeedEnvOptions
): Promise<SeedTenantIsolationResult> {
  assertSafeSeedEnvironment(options);
  const F = TENANT_ISOLATION_FIXTURES;

  await upsertTenantBundle(prisma, F.legacyWo);
  await upsertTenantBundle(prisma, F.agencyWo);
  await upsertTenantBundle(prisma, F.coupleA);
  await upsertTenantBundle(prisma, F.coupleB);
  await upsertPrePayQuizSession(prisma);
  await upsertCoupleEditorialFixtures(prisma, F.coupleA);
  await upsertCoupleEditorialFixtures(prisma, F.coupleB);
  await upsertFixtureOrders(prisma);

  return {
    counts: {
      tenants: F.allIds.tenants.length,
      events: F.allIds.events.length,
      eventConfigs: F.allIds.eventConfigs.length,
      quizSessions: F.allIds.quizSessions.length,
      orders: F.allIds.orders.length,
      invitationDesigns: F.allIds.invitationDesigns.length,
      scannerAccesses: F.allIds.scannerAccesses.length,
    },
  };
}

/**
 * Cleans up ONLY deterministic MAR-6 fixture records by explicit IDs.
 * Never touches unrelated tenant/event/order records.
 */
export async function cleanupTenantIsolationFixtures(
  prisma: SeedPrismaClient,
  options?: SafeSeedEnvOptions
): Promise<void> {
  assertSafeSeedEnvironment(options);
  const { allIds } = TENANT_ISOLATION_FIXTURES;

  await prisma.order.deleteMany({ where: { id: { in: [...allIds.orders] } } });
  await prisma.scannerAccess.deleteMany({ where: { id: { in: [...allIds.scannerAccesses] } } });
  await prisma.invitationDesign.deleteMany({
    where: { id: { in: [...allIds.invitationDesigns] } },
  });
  await prisma.quizSession.deleteMany({ where: { id: { in: [...allIds.quizSessions] } } });
  await prisma.eventConfig.deleteMany({ where: { id: { in: [...allIds.eventConfigs] } } });
  await prisma.event.deleteMany({ where: { id: { in: [...allIds.events] } } });
  await prisma.tenant.deleteMany({ where: { id: { in: [...allIds.tenants] } } });
}
