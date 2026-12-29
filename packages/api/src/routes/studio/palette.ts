import sharp from 'sharp';
import { z } from 'zod';
import { computeWcagContrastRatio, DesignTokensV1Schema } from './design';
import { type DraftPhoto, MAX_BYTES, unreadable } from './draft-storage';

type RGB = [number, number, number];
type Colors = Omit<z.infer<typeof DesignTokensV1Schema>['palette'], 'source' | 'contrast'>;

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const BUTTON_LIGHT = '#ffffff';
const BUTTON_DARK = '#1c1917';
const MIN_TEXT_CONTRAST = 4.5;
const MIN_ACCENT_CONTRAST = 3.0;
const MUTED_SHIFT_MAX = 0.28;
const PCA_BINS = 256;
const PCA_QUANTILES = [0.1, 0.3, 0.5, 0.7, 0.9] as const;

// MAR-21 Preview.modes in blueprint order. Primary uses the middle luminance swatch.
const samples: Record<string, Omit<Colors, 'text_muted'>> = {
  L29XFVmRAKc: {
    background: '#0e0d0d',
    surface: '#191716',
    primary: '#332e2b',
    text_primary: '#cdccc9',
    accent: '#a4a2a0',
  },
  mLIurLmSRAY: {
    background: '#faf8f7',
    surface: '#f3efeb',
    primary: '#d2bea6',
    text_primary: '#664a32',
    accent: '#766b5f',
  },
  SiniLJkXhMc: {
    background: '#0d0d0c',
    surface: '#161614',
    primary: '#272921',
    text_primary: '#cbcac8',
    accent: '#a2a3a0',
  },
  IfjHaIoAoqE: {
    background: '#f7f7f6',
    surface: '#edeceb',
    primary: '#bebdb8',
    text_primary: '#3e3427',
    accent: '#6c6a65',
  },
};

export function extractionSchema(id: string) {
  const prefix = 'drafts/' + id.toLowerCase() + '/';
  const draftKey = z
    .string()
    .refine(
      (key) =>
        key.startsWith(prefix) &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.webp$/.test(
          key.slice(prefix.length)
        )
    );
  return z.union([
    z.object({ draft_photo_key: draftKey }).strict(),
    z.object({ sample_photo_id: z.string().refine((sid) => Object.hasOwn(samples, sid)) }).strict(),
  ]);
}

function rgbToHex(rgb: RGB): string {
  return (
    '#' +
    rgb
      .map((channel) =>
        Math.max(0, Math.min(255, Math.round(channel)))
          .toString(16)
          .padStart(2, '0')
      )
      .join('')
  );
}

function hexToRgb(hex: string): RGB {
  if (!HEX_COLOR_RE.test(hex)) throw new Error('Invalid 6-digit hex color');
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function mixRgb(from: RGB, to: RGB, t: number): RGB {
  return [
    from[0] + (to[0] - from[0]) * t,
    from[1] + (to[1] - from[1]) * t,
    from[2] + (to[2] - from[2]) * t,
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function exactContrast(a: string, b: string): number {
  const lumA = relativeLuminance(a);
  const lumB = relativeLuminance(b);
  return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
}

function passesContrast(a: string, b: string, min: number): boolean {
  return exactContrast(a, b) >= min && computeWcagContrastRatio(a, b) >= min;
}

function dot(a: RGB, b: RGB) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

// Power iteration from all three axes avoids a seed orthogonal to the dominant direction.
function principalAxis(matrix: RGB[]) {
  let best: RGB = [0, 0, 0];
  let variance = 0;
  for (let i = 0; i < 3; i++) {
    let axis: RGB = [0, 0, 0];
    axis[i] = 1;
    for (let step = 0; step < 16; step++) {
      const x = dot(matrix[0], axis),
        y = dot(matrix[1], axis),
        z = dot(matrix[2], axis);
      const norm = Math.hypot(x, y, z);
      if (!norm) break;
      axis = [x / norm, y / norm, z / norm];
      if (norm > variance) {
        best = axis;
        variance = norm;
      }
    }
  }
  return best;
}

function covarianceMatrix(pixels: Buffer, mean: RGB): RGB[] {
  const cov: RGB[] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < pixels.length; i += 3) {
    const r = pixels[i] - mean[0];
    const g = pixels[i + 1] - mean[1];
    const b = pixels[i + 2] - mean[2];
    cov[0][0] += r * r;
    cov[0][1] += r * g;
    cov[0][2] += r * b;
    cov[1][1] += g * g;
    cov[1][2] += g * b;
    cov[2][2] += b * b;
  }
  cov[1][0] = cov[0][1];
  cov[2][0] = cov[0][2];
  cov[2][1] = cov[1][2];
  return cov;
}

function extractPcaSwatches(pixels: Buffer): RGB[] {
  const count = pixels.length / 3;
  const mean: RGB = [0, 0, 0];
  for (let i = 0; i < pixels.length; i += 3) {
    mean[0] += pixels[i];
    mean[1] += pixels[i + 1];
    mean[2] += pixels[i + 2];
  }
  mean[0] /= count;
  mean[1] /= count;
  mean[2] /= count;

  const axis = principalAxis(covarianceMatrix(pixels, mean));
  let minProj = Infinity;
  let maxProj = -Infinity;
  for (let i = 0; i < pixels.length; i += 3) {
    const proj =
      (pixels[i] - mean[0]) * axis[0] +
      (pixels[i + 1] - mean[1]) * axis[1] +
      (pixels[i + 2] - mean[2]) * axis[2];
    if (proj < minProj) minProj = proj;
    if (proj > maxProj) maxProj = proj;
  }
  const span = maxProj - minProj;
  if (span < 1e-6) return [mean, mean, mean, mean, mean];

  const binCount = new Uint32Array(PCA_BINS);
  const binR = new Float64Array(PCA_BINS);
  const binG = new Float64Array(PCA_BINS);
  const binB = new Float64Array(PCA_BINS);
  for (let i = 0; i < pixels.length; i += 3) {
    const proj =
      (pixels[i] - mean[0]) * axis[0] +
      (pixels[i + 1] - mean[1]) * axis[1] +
      (pixels[i + 2] - mean[2]) * axis[2];
    const bin = Math.min(PCA_BINS - 1, Math.floor(((proj - minProj) / span) * PCA_BINS));
    binCount[bin]++;
    binR[bin] += pixels[i];
    binG[bin] += pixels[i + 1];
    binB[bin] += pixels[i + 2];
  }

  const swatches = PCA_QUANTILES.map((quantile) => {
    const target = quantile * count;
    let seen = 0;
    for (let bin = 0; bin < PCA_BINS; bin++) {
      if (!binCount[bin]) continue;
      seen += binCount[bin];
      if (seen >= target) {
        return [
          binR[bin] / binCount[bin],
          binG[bin] / binCount[bin],
          binB[bin] / binCount[bin],
        ] as RGB;
      }
    }
    return mean;
  });
  return swatches.sort((a, b) => relativeLuminance(rgbToHex(a)) - relativeLuminance(rgbToHex(b)));
}

function solveToward(seed: RGB, target: RGB, surfaces: string[], min: number): string {
  const initial = rgbToHex(seed);
  if (surfaces.every((surface) => passesContrast(initial, surface, min))) return initial;
  let lo = 0;
  let hi = 1;
  for (let step = 0; step < 16; step++) {
    const mid = (lo + hi) / 2;
    const candidate = rgbToHex(mixRgb(seed, target, mid));
    if (surfaces.every((surface) => passesContrast(candidate, surface, min))) hi = mid;
    else lo = mid;
  }
  return rgbToHex(mixRgb(seed, target, hi));
}

function rgbDistanceSq(a: RGB, b: RGB): number {
  return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
}

function solvePrimary(seed: RGB): string {
  const initial = rgbToHex(seed);
  if (
    passesContrast(BUTTON_LIGHT, initial, MIN_TEXT_CONTRAST) ||
    passesContrast(BUTTON_DARK, initial, MIN_TEXT_CONTRAST)
  ) {
    return initial;
  }
  const darkened = solveToward(seed, [0, 0, 0], [BUTTON_LIGHT], MIN_TEXT_CONTRAST);
  const lightened = solveToward(seed, [255, 255, 255], [BUTTON_DARK], MIN_TEXT_CONTRAST);
  return rgbDistanceSq(seed, hexToRgb(darkened)) <= rgbDistanceSq(seed, hexToRgb(lightened))
    ? darkened
    : lightened;
}

function solveTextMuted(textPrimary: string, background: string, surface: string): string {
  const textRgb = hexToRgb(textPrimary);
  const bgRgb = hexToRgb(background);
  const bgGray = Math.round(0.2126 * bgRgb[0] + 0.7152 * bgRgb[1] + 0.0722 * bgRgb[2]);
  const bgNeutral: RGB = [bgGray, bgGray, bgGray];
  const fullShift = rgbToHex(mixRgb(textRgb, bgNeutral, MUTED_SHIFT_MAX));
  if (
    passesContrast(fullShift, background, MIN_TEXT_CONTRAST) &&
    passesContrast(fullShift, surface, MIN_TEXT_CONTRAST)
  ) {
    return fullShift;
  }
  let lo = 0;
  let hi = MUTED_SHIFT_MAX;
  for (let step = 0; step < 16; step++) {
    const mid = (lo + hi) / 2;
    const candidate = rgbToHex(mixRgb(textRgb, bgNeutral, mid));
    if (
      passesContrast(candidate, background, MIN_TEXT_CONTRAST) &&
      passesContrast(candidate, surface, MIN_TEXT_CONTRAST)
    ) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return rgbToHex(mixRgb(textRgb, bgNeutral, lo));
}

function solveAccent(swatches: RGB[], background: string): string {
  let seed = swatches[2];
  let bestChroma = -1;
  for (const swatch of swatches) {
    const chroma = Math.max(...swatch) - Math.min(...swatch);
    if (chroma > bestChroma) {
      bestChroma = chroma;
      seed = swatch;
    }
  }
  const target: RGB = relativeLuminance(background) >= 0.5 ? [0, 0, 0] : [255, 255, 255];
  return solveToward(seed, target, [background], MIN_ACCENT_CONTRAST);
}

function photoColors(swatches: RGB[]): Colors {
  const [darkest, , mid, upperMid, lightest] = swatches;
  const background = rgbToHex(mixRgb(lightest, [255, 255, 255], 0.94));
  const surface = rgbToHex(mixRgb(upperMid, [255, 255, 255], 0.86));
  const primary = solvePrimary(mid);
  const textSeed: RGB = [darkest[0] * 0.22, darkest[1] * 0.22, darkest[2] * 0.22];
  const text_primary = solveToward(textSeed, [0, 0, 0], [background, surface], MIN_TEXT_CONTRAST);
  const text_muted = solveTextMuted(text_primary, background, surface);
  const accent = solveAccent(swatches, background);
  return { background, surface, primary, accent, text_primary, text_muted };
}

export function presetPalette() {
  const background = '#faf7f2';
  const surface = '#ece6dc';
  const text_primary = '#1c1917';
  return palette(
    {
      background,
      surface,
      primary: '#2c2520',
      accent: '#8c5a3c',
      text_primary,
      text_muted: solveTextMuted(text_primary, background, surface),
    },
    'preset'
  );
}

function palette(colors: Colors, source: 'sample_photo' | 'pca_photo' | 'preset') {
  if (!Object.values(colors).every((hex) => HEX_COLOR_RE.test(hex))) throw unreadable();
  const { primary, text_muted } = colors;
  const label =
    exactContrast(BUTTON_LIGHT, primary) >= exactContrast(BUTTON_DARK, primary)
      ? BUTTON_LIGHT
      : BUTTON_DARK;
  if (
    !passesContrast(label, primary, MIN_TEXT_CONTRAST) ||
    !passesContrast(colors.accent, colors.background, MIN_ACCENT_CONTRAST) ||
    ![colors.background, colors.surface].every(
      (surface) =>
        passesContrast(colors.text_primary, surface, MIN_TEXT_CONTRAST) &&
        passesContrast(text_muted, surface, MIN_TEXT_CONTRAST)
    )
  )
    throw unreadable();
  const { background, surface, text_primary, accent } = colors;
  return DesignTokensV1Schema.shape.palette.parse({
    source,
    ...colors,
    contrast: {
      wcag_level: 'AA',
      text_on_background: computeWcagContrastRatio(text_primary, background),
      text_on_surface: computeWcagContrastRatio(text_primary, surface),
      accent_on_background: computeWcagContrastRatio(accent, background),
    },
  });
}

export function samplePalette(id: string) {
  const sample = samples[id];
  const primary = solvePrimary(hexToRgb(sample.primary));
  const text_muted = solveTextMuted(sample.text_primary, sample.background, sample.surface);
  return palette({ ...sample, primary, text_muted }, 'sample_photo');
}

export async function photoPalette({ bytes, contentType }: DraftPhoto) {
  if (bytes.length < 1 || bytes.length > MAX_BYTES) throw unreadable();
  // Reject vector/document loaders before passing untrusted input to libvips.
  const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const webp =
    bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
  if (!png && !jpeg && !webp) throw unreadable();
  try {
    const image = sharp(bytes, { limitInputPixels: 4096 * 4096, failOn: 'warning' });
    const metadata = await image.metadata();
    if ('image/' + metadata.format !== contentType || (metadata.pages ?? 1) > 1) throw unreadable();
    const { data: pixels, info } = await image
      .resize(256, 256, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.channels !== 3 || pixels.length < 3 || pixels.length % 3 !== 0) throw unreadable();
    return palette(photoColors(extractPcaSwatches(pixels)), 'pca_photo');
  } catch {
    throw unreadable();
  }
}
