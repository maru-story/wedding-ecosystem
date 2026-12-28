import { z } from 'zod';

const DESIGN_TOKENS_SCHEMA_VERSION = '1.0.0' as const;
const HEX_COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/;
const PRESET_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
const FONT_FAMILY_REGEX = /^[A-Za-z0-9 ,'"-]{1,100}$/;
const CSS_EASING_KEYWORDS = new Set(['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out']);
const CUBIC_BEZIER_REGEX =
  /^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/;
const MOTION_DURATION_MIN_MS = 1;
const MOTION_DURATION_MAX_MS = 1000;
const COPY_TAGLINE_MAX_LENGTH = 120;

const HexColorSchema = z
  .string()
  .regex(HEX_COLOR_REGEX, 'Expected a 6-digit hex color in #RRGGBB format');

function relativeLuminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((offset) => {
    const srgb = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function computeWcagContrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

function isValidCssEasing(value: string): boolean {
  if (value.length > 64) return false;
  if (CSS_EASING_KEYWORDS.has(value)) return true;
  const match = CUBIC_BEZIER_REGEX.exec(value);
  if (!match) return false;
  const nums = match.slice(1, 5).map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return false;
  const [x1, y1, x2, y2] = nums;
  return x1 >= 0 && x1 <= 1 && x2 >= 0 && x2 <= 1 && Math.abs(y1) <= 10 && Math.abs(y2) <= 10;
}

const FontFamilySchema = z
  .string()
  .regex(FONT_FAMILY_REGEX, 'Font family contains disallowed CSS characters')
  .refine((value) => value.trim().length > 0, 'Font family cannot be empty');

const ArtDirectionSchema = z.enum([
  'editorial_magazine',
  'modern_gallery',
  'cinema',
  'music_vinyl',
]);

const VisualPacingSchema = z.enum(['quiet_timeless', 'warm_intimate', 'bold_kinetic']);

const EventFormatSchema = z.enum(['intimate_modern', 'grand_celebration', 'modern_heritage']);

const LocaleSchema = z.enum(['id', 'en']);

const PaletteSourceSchema = z.enum(['pca_photo', 'sample_photo', 'preset']);

const WcagLevelSchema = z.enum(['AA', 'AAA']);

const PaletteContrastSchema = z
  .object({
    text_on_background: z.number().min(4.5).max(21),
    text_on_surface: z.number().min(4.5).max(21),
    accent_on_background: z.number().min(3.0).max(21),
    wcag_level: WcagLevelSchema,
  })
  .superRefine((contrast, ctx) => {
    if (contrast.wcag_level !== 'AAA') {
      return;
    }

    if (contrast.text_on_background < 7) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['text_on_background'],
        message: 'wcag_level AAA requires text_on_background >= 7',
      });
    }

    if (contrast.text_on_surface < 7) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['text_on_surface'],
        message: 'wcag_level AAA requires text_on_surface >= 7',
      });
    }
  });

const PaletteTokensSchema = z
  .object({
    source: PaletteSourceSchema,
    background: HexColorSchema,
    surface: HexColorSchema,
    primary: HexColorSchema,
    accent: HexColorSchema,
    text_primary: HexColorSchema,
    text_muted: HexColorSchema,
    contrast: PaletteContrastSchema,
  })
  .superRefine((palette, ctx) => {
    // Guard against malformed hex values in Zod v3 where superRefine still runs after child issues.
    const hexValues = [
      palette.background,
      palette.surface,
      palette.primary,
      palette.accent,
      palette.text_primary,
      palette.text_muted,
    ];
    if (hexValues.some((hex) => !HexColorSchema.safeParse(hex).success)) {
      return;
    }

    const minTextRatio = palette.contrast.wcag_level === 'AAA' ? 7.0 : 4.5;
    const textOnBackground = computeWcagContrastRatio(palette.text_primary, palette.background);
    const textOnSurface = computeWcagContrastRatio(palette.text_primary, palette.surface);
    const accentOnBackground = computeWcagContrastRatio(palette.accent, palette.background);

    if (textOnBackground < minTextRatio) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['contrast', 'text_on_background'],
        message: `Actual contrast ratio ${textOnBackground} is below ${minTextRatio} for ${palette.contrast.wcag_level}`,
      });
    }
    if (textOnSurface < minTextRatio) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['contrast', 'text_on_surface'],
        message: `Actual contrast ratio ${textOnSurface} is below ${minTextRatio} for ${palette.contrast.wcag_level}`,
      });
    }
    if (accentOnBackground < 3.0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['contrast', 'accent_on_background'],
        message: `Actual accent contrast ratio ${accentOnBackground} is below 3.0`,
      });
    }
  })
  .transform((palette) => ({
    ...palette,
    contrast: {
      ...palette.contrast,
      text_on_background: computeWcagContrastRatio(palette.text_primary, palette.background),
      text_on_surface: computeWcagContrastRatio(palette.text_primary, palette.surface),
      accent_on_background: computeWcagContrastRatio(palette.accent, palette.background),
    },
  }));

const TypographyTokensSchema = z.object({
  preset_id: z.string().regex(PRESET_ID_REGEX, 'preset_id contains disallowed characters'),
  heading_family: FontFamilySchema,
  body_family: FontFamilySchema,
});

const MotionIntensitySchema = z.enum(['subtle', 'moderate', 'expressive']);

const ReducedMotionFallbackSchema = z.enum(['instant', 'fade']);

const MotionTokensSchema = z.object({
  duration_ms: z.number().int().min(MOTION_DURATION_MIN_MS).max(MOTION_DURATION_MAX_MS),
  easing: z.string().min(1).max(64).refine(isValidCssEasing, 'Invalid CSS easing function'),
  intensity: MotionIntensitySchema,
  reduced_motion_fallback: ReducedMotionFallbackSchema,
});

const CopyTokensSchema = z.object({
  tagline: z.string().max(COPY_TAGLINE_MAX_LENGTH),
  cover_eyebrow: z.string(),
  opening_note: z.string(),
  story_intro: z.string(),
  closing_note: z.string(),
  couple_song_hint: z.string().nullable(),
});

export const EDITORIAL_SECTION_TYPES = [
  'cover',
  'bride_groom',
  'story',
  'akad_resepsi',
  'gallery',
  'rsvp',
  'closing',
] as const;

export type EditorialSectionType = (typeof EDITORIAL_SECTION_TYPES)[number];

const EDITORIAL_SECTION_SET = new Set<string>(EDITORIAL_SECTION_TYPES);

export function isEditorialSectionType(value: string): value is EditorialSectionType {
  return EDITORIAL_SECTION_SET.has(value);
}

export const SectionTypeSchema = z.enum([...EDITORIAL_SECTION_TYPES, 'gift', 'messages']);

const SectionsOrderSchema = z.array(SectionTypeSchema).min(1);

export const DesignTokensV1Schema = z.object({
  schema_version: z.literal(DESIGN_TOKENS_SCHEMA_VERSION),
  art_direction: ArtDirectionSchema,
  visual_pacing: VisualPacingSchema,
  event_format: EventFormatSchema,
  locale: LocaleSchema,
  palette: PaletteTokensSchema,
  typography: TypographyTokensSchema,
  motion: MotionTokensSchema,
  copy: CopyTokensSchema,
  sections_order: SectionsOrderSchema,
});

type Design = z.infer<typeof DesignTokensV1Schema>;
export const quizSchema = z
  .object({
    art_direction: ArtDirectionSchema,
    visual_pacing: VisualPacingSchema,
    event_format: EventFormatSchema,
    tagline: z.string().max(COPY_TAGLINE_MAX_LENGTH),
    couple_song_hint: z.string().max(200),
    draft_photo_key: z.string().max(512),
    design_tokens: DesignTokensV1Schema,
  })
  .partial()
  .strict();

export function invitation({ palette, typography, art_direction }: Design) {
  return {
    primary_color: palette.primary,
    secondary_color: palette.surface,
    accent_color: palette.accent,
    background_color: palette.background,
    text_color: palette.text_primary,
    font_family: typography.body_family,
    font_heading: typography.heading_family,
    template_id: art_direction,
  };
}
