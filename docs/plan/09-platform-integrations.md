# Phase 9 — Platform & Integrations

Status: **planned** (the § 1 subscription/delivery layer shipped 2026-12, pulled forward
into the Phase 0 window) · Depends on: all prior phases · Milestone: **M10 — platform-ready**

## Goal

Everything that turns the engine into a deployable platform: persistent domain events with
webhook fan-out, customer/loyalty accounts, the offline-sync design, external integrations
(printers, payment terminals, delivery aggregators, accounting), and the operational hardening
pass (rate limits, request logging, readiness).

## Dependencies

- All phases — this consumes and hardens everything.

## Work items

### 1. Event persistence, replay & webhooks (scope 97–98)

Status: **pulled forward** — decided 2026-12 to land the subscription/delivery layer
alongside the Phase 0 event scaffold instead of waiting for this phase. Phase 0 ships the
durable `domain_events` log, the post-commit bus, and the channel consumers (SSE stream,
webhook enqueue trigger). **Shipped 2026-12**: `domain_events` + `EventLogger` + bus,
catalog category/tax class producers, `GET /workspace/events` (cursor reconnect), and the
full subscription/delivery layer below — workspace-scoped subscriptions under
`webhook:manage` (`GET|POST /workspace/webhooks`, `PATCH|DELETE /{id}`,
`GET /{id}/deliveries`, `POST /{id}/deliveries/{deliveryId}/redeliver`), AES-256-GCM
secrets, signed delivery, the backoff/dead-letter ladder, and the table-driven worker.
The subscription/delivery decisions below are settled — do not re-litigate them:

- **Payloads are notification-only** (entity id + type + seq). Webhook consumers refetch
  state through the normal API; the delivery is a pointer, not a data dump.
- **Subscriptions are workspace-scoped** and managed under a `webhook:manage` permission
  (admin-granted). A subscription is `url` + `secret` + `event_types` filter (empty = all)
  + `is_active`.
- **Delivery is table-driven, no external queue.** Each committed event inserts one
  `webhook_deliveries` row per matching active subscription (`pending`). A worker polls due
  deliveries (~5s), triggered immediately by the post-commit bus for low latency.
- **Signed delivery.** POSTs carry `X-RM-Signature: t=<unix ts>,v1=<hex hmac-sha256>` over
  `timestamp.body`, computed from the subscription secret in memory. Secrets are encrypted
  at rest (AES-256-GCM, key from `WEBHOOK_ENCRYPTION_KEY` in `.env`) — the signer needs the
  plaintext; hashing only works for verifying *inbound* secrets.
- **Retries.** Exponential backoff (~1m / 5m / 30m / 2h), dead-letter after 5 attempts,
  manual redelivery endpoint. `(subscription_id, event_seq)` is unique on deliveries, so
  redelivery is idempotent.
- **Delivery payload envelope**: `{ id (seq), type, workspaceId, occurredAt, payload }` —
  the same shape SSE clients receive.

Remaining in this phase (not pulled forward): retention policy for `domain_events`, replay
tooling that re-dispatches a seq range (to rebuild a projection or re-fire webhooks —
idempotent consumers are a documented requirement), subscription secret rotation, and the
first real integration consumers (printers, aggregators).

### 2. Customers & loyalty (scope 107)

- `customers` (workspace-scoped, name/phone/email, `external_ref`), `customer_orders` link via
  Phase 4's `orders.customer_*`; loyalty: `loyalty_accounts` (points int), `loyalty_ledger`
  (append-only earn/redeem tied to payments/orders). Redeem at payment time through the
  `loyalty` tender, reserved in Phase 6's tender enum.

### 3. Offline sync (scope 99) — design first, then minimal runtime

- Deliverable 1: a written design (`docs/offline-sync.md`): client oplog of idempotent
  mutations keyed by `Idempotency-Key` (Phase 4 made this possible), server-authoritative
  conflict rules (version checks reject stale writes → client resyncs; no server-side merges),
  catalog snapshots with `updated_at` cursors.
- Deliverable 2: cursor-based sync endpoints for catalog/menu (`GET .../sync?since=`) — the
  minimum viable offline story for POS clients.

### 4. Integrations (scope 103–106, 84)

- **Receipt printers**: print-channel abstraction (`src/integrations/printers/`) consuming
  `kitchen.ticket.*` / `payment.check.settled` events; adapter for ESC/POS-over-network as the
  first target; a `printer_jobs` outbox table with retry so printing failures never fail the
  domain mutation.
- **Payment terminals**: terminal handoff design (initiate/refund → terminal URL +
  `processor_reference` written back into the Phase 6 ledger; no card data).
- **Delivery aggregators**: inbound webhook to create takeaway/delivery orders with an
  `external_source`/`external_id` dedupe; outbound status events (`order.placed/completed`).
- **Accounting**: the Phase 6 CSV export hardened into a scheduled summary export (per
  business day, per tender).

### 5. Operational hardening (scope 102, 108–109)

- Rate limiting middleware (per-IP + per-session token bucket) on auth and public token
  routes; structured request logging with request ids (already present) enriched with
  workspace/user context post-auth.
- Readiness endpoint: DB `SELECT 1` + migration-version check, distinct from `/health`
  liveness; startup config validation with fail-fast messages.
- Security pass: session cookie flags, upload MIME/size review, permission-catalog audit
  (every route checked against `requireLevelPermissions`), dependency audit.

## API surface (new)

| Method | Path | Notes |
| --- | --- | --- |
| GET/POST | `/workspace/webhooks` · PATCH/DELETE `/{id}` · GET `/{id}/deliveries` · POST `/{id}/redeliver` | subscription management |
| GET/POST | `/workspace/customers` · GET/PATCH `/{customerId}` | customer directory |
| GET/POST | `/workspace/loyalty/{customerId}/...` | account + ledger reads, manual adjust (permissioned) |
| GET | `/workspace/catalog/sync?since=` | offline cursor sync |
| POST | `/integrations/delivery/{provider}/orders` | public, HMAC-signed aggregator inbound |
| GET | `/ready` | readiness probe |

## Services

`WebhooksService` (+ delivery worker module), `CustomersService`, `LoyaltyService`,
`CatalogSyncService`, integration adapters under `src/integrations/` (each behind a narrow
interface so tests stub the transport).

## Testing plan

- Webhook delivery: signed payload verification, retry/backoff schedule, dead-letter,
  redelivery; consumer idempotency contract test.
- Loyalty earn/redeem math + ledger immutability; redeem as tender through Phase 6 flow.
- Delivery inbound dedupe (`external_id`) + order creation happy path.
- Sync cursor correctness (inserts/updates/deletes since cursor).
- Rate limiter behavior; readiness failing on a killed DB.
- Adapter tests against stubbed transports.

## Definition of done

- [ ] `domain_events` durable + replayable; webhooks with signed delivery and retries.
- [ ] Customers + loyalty ledger operable end-to-end with payments.
- [ ] Offline-sync design doc merged; catalog sync endpoint live.
- [ ] Printer outbox + terminal handoff + aggregator inbound + accounting export all behind
      tested adapters.
- [ ] Rate limiting, request logging, `/ready`, and the security pass landed.
- [ ] Tests green, typecheck clean; `product-scope.md` Platform & Technical rows updated.
