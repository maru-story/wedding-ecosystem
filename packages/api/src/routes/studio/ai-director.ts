import type { PrismaClient } from '@wedding/db';
import { z } from 'zod';
import { getCacheClient } from '../../config/redis/redis';
import {
  type AiDirectorAdapter,
  DeterministicMock,
  baseline,
  plainText,
  validatedDesign,
} from './ai-director-adapter';
import { DesignTokensV1Schema } from './design';
import type { DraftStorageAdapter } from './draft-storage';
import { checkQuiz, DAY, hash, lockQuiz, StudioError } from './orders';
import { extractionSchema, photoPalette, presetPalette, samplePalette } from './palette';

const { visual_pacing, event_format, locale } = DesignTokensV1Schema.shape;
const text = z.string().max(120).trim().pipe(plainText);
const choices = z
  .object({
    art_direction: z.literal('editorial_magazine'),
    visual_pacing,
    event_format,
    locale,
    tagline: text.optional(),
    couple_song_hint: text.nullable().optional(),
  })
  .strict();

export function generationSchema(id: string) {
  const [draft, sample] = extractionSchema(id).options;
  return z.discriminatedUnion('palette_source', [
    choices.extend({ palette_source: z.literal('preset') }),
    choices.extend({ palette_source: z.literal('pca_photo'), ...draft.shape }),
    choices.extend({ palette_source: z.literal('sample_photo'), ...sample.shape }),
  ]);
}

type Input = z.infer<ReturnType<typeof generationSchema>>;
type Design = ReturnType<typeof baseline>;
async function resolvePalette(input: Input, storage?: DraftStorageAdapter) {
  switch (input.palette_source) {
    case 'preset':
      return presetPalette();
    case 'sample_photo':
      return samplePalette(input.sample_photo_id);
    case 'pca_photo':
      if (!storage) throw new StudioError(503, 'Penyimpanan foto belum tersedia');
      return photoPalette(await storage.get(input.draft_photo_key));
  }
}

const DAY_SECONDS = DAY / 1000;
// ARGV[2] identifies a rejected cache entry so a concurrent valid replacement wins.
// Lua errors don't roll back earlier writes. Validate both counters before incrementing.
const reserve = `
local cached = redis.call('GET', KEYS[1])
local function count(key)
  local value = redis.call('GET', key) or '0'
  assert(string.match(value, '^[0-3]$'), 'Invalid generation count')
  return tonumber(value)
end
local session = count(KEYS[2])
local ip = count(KEYS[3])
local left = math.max(0, 3 - math.max(session, ip))
if cached and cached ~= ARGV[2] then return {left,cached} end
if left == 0 then return {-1} end
if redis.call('INCR', KEYS[2]) == 1 then redis.call('EXPIRE', KEYS[2], ARGV[1]) end
if redis.call('INCR', KEYS[3]) == 1 then redis.call('EXPIRE', KEYS[3], 86400) end
return {left - 1}
`;
const reservation = z.union([z.tuple([z.number().int()]), z.tuple([z.number().int(), z.string()])]);

async function lookup(id: string, ip: string, expires: Date, design: Design) {
  const prefix = 'studio:{director}:';
  const key = prefix + 'design:' + hash(JSON.stringify(design));
  const keys = [key, prefix + 'session:' + hash(id), prefix + 'ip:' + hash(ip)];
  const ttl = Math.max(1, Math.ceil((expires.getTime() - Date.now()) / 1000));
  try {
    const redis = getCacheClient();
    if (!redis || redis.status !== 'ready') throw new Error('Redis offline');
    const rejected: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const [remaining, cached] = reservation.parse(
        await redis.eval(reserve, 3, ...keys, ttl, ...rejected)
      );
      if (remaining < 0) throw new StudioError(429, 'Batas pembuatan desain tercapai');
      if (cached === undefined) return { remaining, redis, key };
      const tokens = readCache(cached, design);
      if (tokens) return { remaining, redis, key, tokens };
      rejected.push(cached);
    }
  } catch (error) {
    if (error instanceof StudioError) throw error;
  }
  throw new StudioError(503, 'Kuota desain belum tersedia');
}

function readCache(cached: string, design: Design) {
  try {
    return validatedDesign(JSON.parse(cached), design);
  } catch {
    return undefined;
  }
}

async function requestDesign(provider: AiDirectorAdapter | undefined, design: Design) {
  if (!provider) return;
  try {
    return validatedDesign(await provider.generate(design), design);
  } catch (error) {
    if (provider instanceof DeterministicMock) throw error;
    return undefined;
  }
}

export async function generateDesign(
  db: PrismaClient,
  id: string,
  ip: string,
  input: Input,
  storage: DraftStorageAdapter | undefined,
  provider: AiDirectorAdapter | undefined
) {
  const session = checkQuiz(await db.quizSession.findUnique({ where: { id } }), 'write');
  const palette = await resolvePalette(input, storage);
  const fields = {
    art_direction: input.art_direction,
    visual_pacing: input.visual_pacing,
    event_format: input.event_format,
    locale: input.locale,
    tagline: input.tagline ?? '',
    couple_song_hint: input.couple_song_hint || null,
  };
  const design = baseline({ ...fields, palette });
  const hit = await lookup(session.id, ip, session.expires_at, design);
  const result = hit.tokens ?? (await requestDesign(provider, design));
  const design_tokens = result ?? design;
  const status = 'generated' as const;
  await db.$transaction(async (tx) => {
    await lockQuiz(tx, session.id);
    await tx.quizSession.update({
      where: { id: session.id },
      data: {
        ...fields,
        design_tokens,
        status,
        draft_photo_key: input.palette_source === 'pca_photo' ? input.draft_photo_key : null,
      },
    });
  });
  if (result && !hit.tokens)
    await hit.redis.set(hit.key, JSON.stringify(result), 'EX', DAY_SECONDS).catch(() => undefined);
  return {
    quiz_session_id: session.id,
    status,
    design_tokens,
    cache_hit: !!hit.tokens,
    ai_fallback: !result,
    remaining_generations: hit.remaining,
  };
}
