# Studio purchases and couple upgrades

The [Studio plugin](packages/api/src/routes/studio/studio.ts) serves these routes with
`Cache-Control: no-store`. Send credentials only in the indicated body or header.

| Method and path | Access | Behavior |
| --- | --- | --- |
| `POST /v1/studio/quiz-sessions` | Public | Create a 14-day draft. |
| `GET /v1/studio/quiz-sessions/:id` | Public | Read the draft without tenant or event IDs. |
| `PATCH /v1/studio/quiz-sessions/:id` | Public | Update a draft before conversion or expiry. |
| `POST /v1/studio/quiz-sessions/:id/photo-upload-url` | Public, IP limited | Sign one draft key for a five-minute PUT. |
| `POST /v1/studio/quiz-sessions/:id/extract-palette` | Public, IP limited | Return `{ palette }` for a session photo or curated sample. |
| `POST /v1/studio/quiz-sessions/:id/generate` | Public, session and IP limited | Generate and save an Editorial Magazine design. |
| `POST /v1/studio/checkout` | `Idempotency-Key` | Price the initial tier and return the order and receipt token. |
| `GET /v1/studio/orders/:orderId/status` | `X-Order-Receipt-Token` or bearer receipt | Return payment status. Each eligible paid status read rotates the setup token. |
| `POST /v1/auth/set-password` | JSON body with `token` and `password` | Require at least eight characters and at most 72 UTF-8 bytes. Return `access_token`, `tenant_id`, `event_id` and `redirect_path` of `/login`. An invalid, used or expired credential returns 410. |
| `GET /v1/couple/events/:eventId/upgrade-quote` | Owner bearer JWT | Pass `target_tier=editorial` or `target_tier=signature`. Return current and target tiers, total paid, target price, amount due and currency. |
| `POST /v1/couple/events/:eventId/upgrade` | Owner bearer JWT and `Idempotency-Key` | Send `target_tier` in JSON. Return 201 with order ID, amount due, currency, payment URL and expiry. |
| `GET /v1/couple/events/:eventId/sections` | Owner bearer JWT | Return the couple event's sections strictly filtered to `EditorialSectionType` (`cover`, `bride_groom`, `story`, `akad_resepsi`, `gallery`, `rsvp`, `gift`, `messages`, `closing`). |
| `PATCH /v1/couple/events/:eventId/sections/reorder` | Owner bearer JWT | Send `{ section_ids }` covering all editorial sections. Reorders atomically under an event row lock using the 2-phase negative-temp swap (`cms.repository.ts`), avoiding `P2002`, and syncs `active_sections` and `tokens.sections_order`. |
| `PATCH /v1/couple/events/:eventId/sections/:sectionId` | Owner bearer JWT | Update `content` and/or `is_active` for a single editorial section. Non-editorial floral sections return 403 `FORBIDDEN_SECTION_TYPE`. |
| `GET /v1/couple/events/:eventId/design` | Owner bearer JWT | Return `design` (`tokens` `DesignTokensV1`, `art_direction`, `schema_version`) and read-only `config` (`tier`, `watermark_enabled`, `active_until`, limits) for live preview. |
| `PATCH /v1/couple/events/:eventId/design` | Owner bearer JWT | Send `{ tokens }` matching `DesignTokensV1` with strict CSS typography/easing allowlists, server-computed WCAG 2.1 contrast ratios, and exact `sections_order` match to provisioned editorial sections. Updates `invitation_designs` and `theme_config.invitation` only. Attempting to send `tier`, `watermark_enabled`, `active_until`, `max_guests` or `config` returns 403 `READ_ONLY_ENTITLEMENT`. |
| `POST /v1/payments/dev-mock/simulate` | Local DevMock only | Send `order_id` and an outcome of `paid`, `failed` or `expired`. |

[Couple access](packages/api/src/routes/studio/couple.ts) requires an active client in the
event's active couple tenant. Foreign events and agency or unclassified tenants return 403.
A missing event returns 404. Equal and lower tiers return 409 `INVALID_TIER_TRANSITION`.

[Couple CMS Guard](packages/api/src/middleware/couple-guard/couple-guard.ts) also protects
existing WO routes for `Tenant.kind = 'couple'` while preserving 100% existing behavior for
`agency` and `NULL` tenants: `POST /events` and `/admin/*` return 403 for couple tenants,
and `/cms/sections/*` filters out non-editorial floral sections and rejects mutations against
them with 403.

[Orders](packages/api/src/routes/studio/orders.ts) defines the tier entitlements in IDR.
Lite costs 99,000, Editorial 229,000 and Signature 349,000. Upgrades deduct the sum of
paid order amounts for that event, with a floor of zero. Reusing a key for another request
returns 409. Different keys for the same active quote share one pending order. Payment
rechecks the price under the event configuration lock and preserves any later expiry.

## Draft photos and palettes

Both POST routes use the general Redis IP limit (100 requests per minute, shared with
other general routes). The existing limiter allows traffic when Redis is unavailable.
Missing sessions return 404, converted sessions 409 and expired drafts 410. Both
responses use `Cache-Control: no-store`.

1. Send only `{ content_type, byte_size }` to `photo-upload-url`. Use `image/webp`,
   `image/jpeg` or `image/png` and an integer from 1 through 2,097,152 bytes. A 200
   response contains `{ upload_url, draft_photo_key, expires_in_sec: 300 }`. The API
   generates `drafts/{session_id}/{uuid}.webp`. The suffix is fixed for all three formats.
2. PUT the unmodified file to `upload_url` with the same Content-Type and exact length.
   Resolve local paths against the API origin. Keep signed URLs private.
3. Send exactly `{ draft_photo_key }` to `extract-palette`, or skip upload and send
   `{ sample_photo_id }`. The only accepted MAR-21 Unsplash IDs are
   `L29XFVmRAKc`, `mLIurLmSRAY`, `SiniLJkXhMc` and `IfjHaIoAoqE`.
   IDs are case-sensitive. Unknown IDs, aliases, URLs, foreign keys, mixed inputs
   and extra fields return 400. Missing objects return 404.
   Unreadable, oversized or mislabelled bytes return 422. The API accepts single-frame
   photos up to 16,777,216 pixels and resizes to at most 256 pixels on the longest side.
   [RGB PCA](packages/api/src/routes/studio/palette.ts) and server-calculated WCAG
   contrast produce a 200 response with the DesignTokensV1 (1.0.0) palette.
   No photo is sent to an AI service. Send the photo key or sample ID to `generate` to save a complete design.

The server sets `palette.source` to `pca_photo` for a draft key and `sample_photo`
for a curated sample, including offline lookups. Only `generate` accepts the built-in `preset` source.

| MAR-21 sample ID | Photo | Background | Surface | Primary | Text | Accent | Muted text |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `L29XFVmRAKc` | Arched hallway | `#0e0d0d` | `#191716` | `#332e2b` | `#cdccc9` | `#a4a2a0` | `#979794` |
| `mLIurLmSRAY` | Veil portrait | `#faf8f7` | `#f3efeb` | `#d2bea6` | `#664a32` | `#766b5f` | `#806956` |
| `SiniLJkXhMc` | Palms | `#0d0d0c` | `#161614` | `#272921` | `#cbcac8` | `#a2a3a0` | `#969594` |
| `IfjHaIoAoqE` | Hillside | `#f7f7f6` | `#edeceb` | `#bebdb8` | `#3e3427` | `#6c6a65` | `#726a61` |

`primary` starts from the mid-luminance PCA swatch (or MAR-21 middle swatch) and adjusts
luminance whenever button label contrast (`#FFFFFF` / `#1C1917`) on top of `primary` is
below `4.5:1`. `text_muted` never reuses `accent`; it is derived from `text_primary`
shifted slightly toward background neutral and verified separately against both
`background` and `surface` until both reach `>= 4.5:1`. `accent` is solved independently
against `background` (`>= 3.0:1`).

Select [draft storage](packages/api/src/routes/studio/draft-storage.ts) with
`DRAFT_STORAGE_ADAPTER=r2` and set `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY` and `R2_BUCKET_NAME`. Keep the draft prefix private, grant
the server GET and PUT access, and configure bucket CORS for Studio PUT requests.
Without an adapter, uploads and stored-photo reads return 503. Samples still work.
`local_mock` enables a temporary in-memory PUT and server read in development or CI
(32 photos, 256 pending uploads). Production rejects it at startup and runtime.

Draft access ends at the 14-day session deadline or conversion. Physical deletion
requires an external R2 lifecycle rule expiring `drafts/` objects after 14 days
from upload. For a strict session-based deletion deadline, schedule cleanup by
`quiz_sessions.expires_at` as well, since uploads may happen after session creation.
This API does not install lifecycle rules or a deletion job.

## AI Director

Send a JSON body to [generate](packages/api/src/routes/studio/ai-director.ts).

| Field | Accepted values |
| --- | --- |
| `art_direction` | `editorial_magazine` |
| `visual_pacing` | `quiet_timeless`, `warm_intimate`, `bold_kinetic` |
| `event_format` | `intimate_modern`, `grand_celebration`, `modern_heritage` |
| `locale` | `id` or `en` |
| `tagline`, `couple_song_hint` | Optional plain text, up to 120 characters each. Defaults are an empty tagline and a null song hint. A blank hint becomes null. |
| `palette_source` | `pca_photo` requires this session's `draft_photo_key`. `sample_photo` requires a listed `sample_photo_id`. `preset` accepts neither. |

HTTP 200 returns `{ quiz_session_id, status: "generated", design_tokens, cache_hit, ai_fallback, remaining_generations }`.
GET returns the saved choices and DesignTokensV1 1.0.0. Section order is `cover`, `bride_groom`,
`story`, `akad_resepsi`, `gallery`, `rsvp`, `closing`. The server checks the draft again
under a row lock before saving. Invalid inputs return 400, missing drafts or photos 404,
converted drafts 409, expired drafts 410 and corrupt photos 422.

The [adapter](packages/api/src/routes/studio/ai-director-adapter.ts) uses
`AI_DIRECTOR_PROVIDER=llm` and `AI_DIRECTOR_API_KEY` for OpenAI Chat Completions
(`gpt-4o-mini`, 1,400 completion tokens maximum). The request includes the normalized text
and design, excluding photo bytes, storage keys and session identifiers. The provider may
change four plain-text copy fields. Missing credentials, timeout after 3.5 seconds,
network failure or unsafe output produce a deterministic design with `ai_fallback: true`.
Production rejects `AI_DIRECTOR_PROVIDER=deterministic_mock`.

Redis caches validated provider results for 24 hours under a SHA-256 digest of the
normalized design, including its palette and source. Cache hits are free even when
either quota is exhausted. Each miss atomically reserves one of three attempts over
the session's 14-day lifetime and one of three per IP in a fixed 24-hour window
starting at that IP's first miss. A fallback costs one attempt against each limit
and stays out of the cache. `remaining_generations` is the minimum of the two balances.
A miss with either balance at zero returns 429 and charges neither. Unavailable
quota storage returns 503 before provider access.

**Before rollout**, verify that Cloudflare and Render overwrite untrusted forwarded
IP headers so Fastify receives the correct client IP. Verify that direct requests
to the Render origin cannot bypass the Cloudflare edge.

## Storage and payment adapter

The [Prisma schema](packages/db/prisma/schema.prisma) includes five additive tables.

| Table | Responsibility |
| --- | --- |
| `quiz_sessions` | Prepayment drafts and links to converted events |
| `orders` | Purchase and upgrade ledger, with hashes of additional replay keys in upgrade callback metadata |
| `invitation_designs` | Event design tokens and source quiz |
| `scanner_accesses` | Scanner access credentials |
| `user_password_setup_tokens` | Backend-only token digest, initial password hash, expiry and use time |

[PaymentGatewayAdapter](packages/api/src/routes/studio/gateway.ts) enables DevMock only
with `PAYMENT_ADAPTER=dev_mock` outside production. Selecting it in production fails startup.
Without an adapter checkout is unavailable. No live payment integration is enabled here.

## Local verification

Run `npm run verify-api` at the root after `npm ci`. The [CLI](scripts/verify-api.mjs)
builds the API and dependencies, checks API types and lint, validates Prisma, and runs
Studio unit tests including the production block. It exits 0 on success and 1 on failure.

For live checks, set `DATABASE_URL` to an isolated, migrated PostgreSQL 16 database on
loopback with `test` as a name segment, such as `mar15_test`. Use only the default public
schema. Prepare an empty test database with `npm run migrate:deploy --workspace=packages/db`.
The RLS fixture requires permission to create a non-bypass test role and grant it access.
Set `UPSTASH_REDIS_CACHE_URL` to an isolated loopback Redis instance such as
`redis://127.0.0.1:6380`. The CLI checks drift and runs RLS, Studio, couple CMS, draft
PCA and AI Director integration tests. The AI suite stubs provider HTTP and uses real Redis.
Without `DATABASE_URL`, it reports these checks as skipped.

For the full HTTP flow, use an isolated local test database and Redis. Set `CI=1`,
`PAYMENT_ADAPTER=dev_mock`, `AI_DIRECTOR_PROVIDER=deterministic_mock` and
`DRAFT_STORAGE_ADAPTER=local_mock`. Leave
`PRODUCTION_URL` unset and run `npm run test:e2e --workspace=packages/api`.
