import { z } from 'zod';

const DESIGN_TOKENS_SCHEMA_VERSION = '1.0.0' as const;
const HEX_COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/;
const MOTION_DURATION_MIN_MS = 1;
const MOTION_DURATION_MAX_MS = 1000;
const COPY_TAGLINE_MAX_LENGTH = 120;

const HexColorSchema = z
  .string()
  .regex(HEX_COLOR_REGEX, 'Expected a 6-digit hex color in #RRGGBB format');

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

const PaletteTokensSchema = z.object({
  source: PaletteSourceSchema,
  background: HexColorSchema,
  surface: HexColorSchema,
  primary: HexColorSchema,
  accent: HexColorSchema,
  text_primary: HexColorSchema,
  text_muted: HexColorSchema,
  contrast: PaletteContrastSchema,
});

const TypographyTokensSchema = z.object({
  preset_id: z.string().min(1),
  heading_family: z.string().min(1),
  body_family: z.string().min(1),
});

const MotionIntensitySchema = z.enum(['subtle', 'moderate', 'expressive']);

const ReducedMotionFallbackSchema = z.enum(['instant', 'fade']);

const MotionTokensSchema = z.object({
  duration_ms: z.number().int().min(MOTION_DURATION_MIN_MS).max(MOTION_DURATION_MAX_MS),
  easing: z.string().min(1),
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
  'gift',
  'messages',
  'closing',
] as const;

export type EditorialSectionType = (typeof EDITORIAL_SECTION_TYPES)[number];

const EDITORIAL_SECTION_SET = new Set<string>(EDITORIAL_SECTION_TYPES);

export function isEditorialSectionType(value: string): value is EditorialSectionType {
  return EDITORIAL_SECTION_SET.has(value);
}

export const SectionTypeSchema = z.enum(EDITORIAL_SECTION_TYPES);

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
