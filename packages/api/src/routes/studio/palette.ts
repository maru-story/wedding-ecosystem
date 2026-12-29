import sharp from 'sharp';
import { z } from 'zod';
import { computeWcagContrastRatio, DesignTokensV1Schema } from './design';
import { type DraftPhoto, MAX_BYTES, unreadable } from './draft-storage';

type RGB = [number, number, number];
type Colors = Omit<z.infer<typeof DesignTokensV1Schema>['palette'], 'source' | 'contrast'>;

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
    z.object({ sample_photo_id: z.string().refine((id) => Object.hasOwn(samples, id)) }).strict(),
  ]);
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

function dominantColor(pixels: Buffer): RGB {
  const sum: RGB = [0, 0, 0];
  const count = pixels.length / 3;
  for (let i = 0; i < pixels.length; i++) sum[i % 3] += pixels[i];
  const matrix: RGB[] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < pixels.length; i += 3) {
    const r = pixels[i] - sum[0] / count,
      g = pixels[i + 1] - sum[1] / count,
      b = pixels[i + 2] - sum[2] / count;
    matrix[0][0] += r * r;
    matrix[0][1] += r * g;
    matrix[0][2] += r * b;
    matrix[1][1] += g * g;
    matrix[1][2] += g * b;
    matrix[2][2] += b * b;
  }
  matrix[1][0] = matrix[0][1];
  matrix[2][0] = matrix[0][2];
  matrix[2][1] = matrix[1][2];
  const axis = principalAxis(matrix);
  const threshold = dot(sum, axis) / count;
  const high: RGB = [0, 0, 0],
    low: RGB = [0, 0, 0];
  let n = 0;
  for (let i = 0; i < pixels.length; i += 3) {
    const point: RGB = [pixels[i], pixels[i + 1], pixels[i + 2]];
    const group = dot(point, axis) >= threshold ? high : low;
    if (group === high) n++;
    for (let j = 0; j < 3; j++) group[j] += point[j];
  }
  // Uniform images have zero variance and land entirely in the high group.
  const [r, g, b] = n >= count / 2 ? high : low;
  const size = Math.max(n, count - n);
  return [r / size, g / size, b / size];
}

function photoColors(rgb: RGB): Colors {
  const hex = (scale: number, white = 0) =>
    '#' +
    rgb
      .map((c) =>
        Math.round(c * scale + white * 255)
          .toString(16)
          .padStart(2, '0')
      )
      .join('');
  const background = hex(0.06, 0.94);
  const surface = hex(0.14, 0.86);
  const primary = hex(1);
  const text_primary = hex(0.22);
  // Leave margin above 3 because the shared ratio helper rounds to two decimals.
  const accent = computeWcagContrastRatio(primary, background) > 3 ? primary : hex(0.5);
  return { background, surface, primary, accent, text_primary, text_muted: hex(0.43) };
}

function palette(colors: Colors, source: 'sample_photo' | 'pca_photo') {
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
  // All four accents clear the 4.5:1 text threshold on both preview surfaces.
  return palette({ ...sample, text_muted: sample.accent }, 'sample_photo');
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
    const pixels = await image
      .resize(256, 256, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .raw()
      .toBuffer();
    return palette(photoColors(dominantColor(pixels)), 'pca_photo');
  } catch {
    throw unreadable();
  }
}
