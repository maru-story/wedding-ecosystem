# Studio purchases and couple upgrades

The [Studio plugin](packages/api/src/routes/studio/studio.ts) serves these routes with
`Cache-Control: no-store`. Send credentials only in the indicated body or header.

| Method and path | Access | Behavior |
| --- | --- | --- |
| `POST /v1/studio/quiz-sessions` | Public | Create a 14-day draft. |
| `GET /v1/studio/quiz-sessions/:id` | Public | Read the draft without tenant or event IDs. |
| `PATCH /v1/studio/quiz-sessions/:id` | Public | Update a draft before conversion or expiry. |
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
The CLI checks schema drift and runs the RLS and Studio integration suites.
Without `DATABASE_URL`, it reports these checks as skipped.

For the full HTTP flow, use an isolated local test database and Redis, set `CI=1` and
`PAYMENT_ADAPTER=dev_mock`, leave `PRODUCTION_URL` unset, and run
`npm run test:e2e --workspace=packages/api`.
