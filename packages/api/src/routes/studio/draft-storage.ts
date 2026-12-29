import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { z } from 'zod';
import { DAY, StudioError } from './orders';

export const MAX_BYTES = 2 * 1024 * 1024;
export const PUT_SECONDS = 300;
export const imageTypes = ['image/webp', 'image/jpeg', 'image/png'] as const;
export const uploadSchema = z
  .object({
    content_type: z.enum(imageTypes),
    byte_size: z.number().int().min(1).max(MAX_BYTES),
  })
  .strict();

type Upload = z.infer<typeof uploadSchema>;
export type DraftPhoto = { bytes: Buffer; contentType: string };
export interface DraftStorageAdapter {
  sign(key: string, upload: Upload): Promise<string>;
  get(key: string): Promise<DraftPhoto>;
}

function requireLocal() {
  if (process.env.NODE_ENV === 'production' || process.env.DRAFT_STORAGE_ADAPTER !== 'local_mock')
    throw new Error('local_mock is disabled');
}

export const localPutPath = '/v1/studio/local-drafts/';
export class LocalDraftStorage implements DraftStorageAdapter {
  private readonly pending = new Map<string, Upload & { key: string; until: number }>();
  private readonly photos = new Map<string, DraftPhoto & { until: number }>();

  constructor() {
    requireLocal();
  }

  async sign(key: string, upload: Upload) {
    requireLocal();
    const now = Date.now();
    for (const [id, grant] of this.pending) if (grant.until <= now) this.pending.delete(id);
    if (this.pending.size >= 256) throw new StudioError(429, 'Terlalu banyak unggahan');
    const id = randomUUID();
    this.pending.set(id, { ...upload, key, until: now + PUT_SECONDS * 1000 });
    return localPutPath + id;
  }

  put(id: string, contentType: string | undefined, bytes: unknown) {
    requireLocal();
    const grant = this.pending.get(id);
    if (!grant || grant.until <= Date.now()) throw new StudioError(403, 'Unggahan kedaluwarsa');
    if (
      !Buffer.isBuffer(bytes) ||
      bytes.length !== grant.byte_size ||
      contentType !== grant.content_type
    )
      throw new StudioError(400, 'Ukuran atau tipe foto tidak sesuai');
    this.pending.delete(id);
    // Bound development memory even if clients keep creating sessions.
    if (this.photos.size >= 32) this.photos.delete(this.photos.keys().next().value!);
    this.photos.set(grant.key, { bytes, contentType, until: Date.now() + 14 * DAY });
  }

  async get(key: string) {
    requireLocal();
    const photo = this.photos.get(key);
    if (!photo || photo.until <= Date.now()) {
      this.photos.delete(key);
      throw new StudioError(404, 'Foto tidak ditemukan');
    }
    return photo;
  }
}

export function unreadable() {
  return new StudioError(422, 'Foto tidak dapat dibaca');
}

function r2Storage(): DraftStorageAdapter {
  const {
    R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY,
    R2_BUCKET_NAME: Bucket,
  } = process.env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !Bucket)
    throw new Error('Draft R2 configuration incomplete');
  const client = new S3Client({
    region: 'auto',
    endpoint: 'https://' + R2_ACCOUNT_ID + '.r2.cloudflarestorage.com',
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
    // The SDK cannot calculate a payload checksum before the browser has uploaded the file.
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
  return {
    sign(Key, { byte_size, content_type }) {
      const command = new PutObjectCommand({
        Bucket,
        Key,
        ContentLength: byte_size,
        ContentType: content_type,
      });
      return getSignedUrl(client, command, {
        expiresIn: PUT_SECONDS,
        signableHeaders: new Set(['content-length', 'content-type']),
      });
    },
    async get(Key) {
      try {
        const result = await client.send(
          new GetObjectCommand({ Bucket, Key, Range: 'bytes=0-' + MAX_BYTES }),
          { abortSignal: AbortSignal.timeout(10000) }
        );
        const { Body, ContentType, ContentLength } = result;
        if (!(Body instanceof Readable)) throw unreadable();
        try {
          if (!ContentType || !ContentLength || ContentLength > MAX_BYTES) throw unreadable();
          const bytes = Buffer.alloc(ContentLength);
          let offset = 0;
          for await (const chunk of Body) {
            if (!(chunk instanceof Uint8Array) || offset + chunk.byteLength > bytes.length)
              throw unreadable();
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          if (offset !== bytes.length) throw unreadable();
          return { bytes, contentType: ContentType };
        } finally {
          Body.destroy();
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'NoSuchKey')
          throw new StudioError(404, 'Foto tidak ditemukan');
        throw unreadable();
      }
    },
  };
}

export function resolveDraftStorage(): DraftStorageAdapter | undefined {
  switch (process.env.DRAFT_STORAGE_ADAPTER) {
    case 'local_mock':
      return new LocalDraftStorage();
    case 'r2':
      return r2Storage();
    case undefined:
      return undefined;
    default:
      throw new Error('Invalid draft storage adapter');
  }
}
