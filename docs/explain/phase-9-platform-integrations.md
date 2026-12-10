# Phase 9 — Platform & Integrations: the engine leaves the building

A guided tour of the planned Phase 9 design, written for a programmer who
does not know restaurant management. This phase is a mixed bag: its event/
webhook layer already shipped (pulled forward into the Phase 0 window), and
the rest — customers & loyalty, offline sync, external integrations, and
operational hardening — is planned. Planned tables get the field-by-field
treatment; shipped pieces cross-reference the Phase 0 doc.

> **Status: mixed.** § 1 (event persistence + webhooks) **shipped 2026-12**
> — see `docs/explain/phase-0-foundations.md` for the built
> `domain_events` / `webhook_subscriptions` / `webhook_deliveries` schemas.
> Everything else here explains the *design* in
> `docs/plan/09-platform-integrations.md`.

**The restaurant problem it solves:** a restaurant does not live in one
system. Its orders arrive from delivery apps, its receipts print on kitchen
printers, its guests expect a loyalty punch card in app form, its accountant
wants a CSV, its POS must survive wifi death, and its owner doesn't want
any of these to require re-training the staff. Phase 9 is the "connect the
engine to the outside world" phase — plus the production hardening
(rate limiting, readiness, security review) that turns a project into a
platform.

---

## 1. Event fan-out — SHIPPED (pulled forward)

The durable `domain_events` log, the post-commit bus, the SSE stream
(`GET /workspace/events`, cursor reconnect), and the full webhook
subscription/delivery layer (signed payloads, retry ladder ~1m/5m/30m/2h,
dead-letter after 5 attempts, manual redelivery, AES-256-GCM-encrypted
secrets) shipped alongside Phase 0. **See
`docs/explain/phase-0-foundations.md` for the field-by-field tour.**

Still remaining in this phase for events:

| Item | Purpose |
| --- | --- |
| Retention policy for `domain_events` | The log grows forever today; decide and implement pruning/rolling |
| Replay tooling | Re-dispatch a seq range to rebuild a projection or re-fire webhooks — **idempotent consumers are a documented requirement**, because redelivery must be safe |
| Subscription secret rotation | Today a secret is set once at create; rotation without downtime needs a two-secret grace period |

---

## 2. Customers & loyalty (planned tables)

**The problem:** "the regular who always orders the Dagwood" should be a
first-class record, and repeat guests should earn points they can spend.

### `customers` — the guest directory

| Field (planned) | Purpose |
| --- | --- |
| `id` / `workspaceId` | PK / tenancy — customers belong to a location |
| `name` / `phone` / `email` | Who they are; phone is the usual unique-ish key in practice |
| `externalRef` (nullable) | Id in an external CRM/app — the dedupe/join handle |

**Example:** `{ name: "Maria", phone: "+1-555-0142", externalRef: "app-user-9182" }`

### `loyalty_accounts` — the points balance

| Field (planned) | Purpose |
| --- | --- |
| `customerId` (FK) | Which guest (one per customer per workspace) |
| `points` (int) | Current balance — a projection kept cheap because the ledger (below) is the truth |

### `loyalty_ledger` — append-only earn/redeem

| Field (planned) | Purpose |
| --- | --- |
| `customerId`, `direction`, `points`, source | One row per earn/redeem, tied to the payment/order that caused it. **Append-only, like every ledger here** — the balance is a sum, corrections are rows |
| redemption linkage | Redeeming spends points as a **`loyalty` tender at payment time** — the enum value Phase 6 reserved for exactly this |

**Example:** Maria earns 42 points on order #238; next visit she redeems 500
for $5.00 — the checkout writes a `loyalty` charge of 500 on the check and a
`redeem` ledger row.

## 3. Offline sync (design + minimal runtime)

**The problem:** POS terminals on restaurant wifi drop mid-service; the
terminal must keep taking orders and reconcile later — without inventing
conflict resolution magic.

- **Deliverable 1 — the design doc** (`docs/offline-sync.md`): a client oplog
  of idempotent mutations keyed by `Idempotency-Key` (Phase 4 made this
  possible), **server-authoritative conflict rules** — a stale `version`
  check rejects the late write (409) and the client resyncs. *No server-side
  merging*: the server is the only arbiter, deliberately.
- **Deliverable 2 — cursor sync endpoints**: `GET /workspace/catalog/sync?since=`
  serves catalog/menu changes since a cursor (`updated_at`-based), the
  minimum viable offline story for POS clients.

## 4. Integrations (planned tables + adapters)

**The problem:** printers, terminals, aggregators, and accounting each need
a boundary that never lets a third-party failure hurt a sale.

### `printer_jobs` — the print outbox

| Field (planned) | Purpose |
| --- | --- |
| `job payload`, `attempts`, `status` | One row per print request, consumed by a worker. **Outbox with retry: a dead printer never fails the domain mutation** — the ticket still exists; the paper is catch-up |

Adapters under `src/integrations/printers/` consume
`kitchen.ticket.*` / `payment.check.settled` events; the first target is
ESC/POS (the thermal-printer protocol every receipt printer speaks) over
the network, behind a narrow interface so tests stub the transport.

### Payment terminals — handoff, not integration

Card-present is a **handoff design**: initiate/refund from the API, the
terminal processes out-of-band, and the result lands as a
`processor_reference` written back into the Phase 6 ledger. Still no card
data — ever.

### Delivery aggregators — signed inbound

A public, HMAC-signed inbound webhook
(`POST /integrations/delivery/{provider}/orders`) creates takeaway/delivery
orders — deduped by **`external_source` + `external_id`** (the aggregator's
own order id), so their at-least-once retries never double-fire the grill.
Outbound, the aggregator subscribes to `order.placed`/`order.completed`
through the normal webhook layer.

### Accounting — the CSV grows up

Phase 6's payment export hardened into a **scheduled per-business-day,
per-tender summary export** — what the accountant actually wants is one
row per day per tender, not a transaction firehose.

## 5. Operational hardening (no tables)

| Item | Purpose |
| --- | --- |
| Rate limiting | Per-IP + per-session token buckets on auth and the public token routes — the takeaway status page must not be a scraping target |
| `/ready` | **Readiness** (DB `SELECT 1` + migration version check), distinct from `/health` liveness — orchestrators need to know "ready for traffic", not just "process alive" |
| Security pass | Session cookie flags review, upload MIME/size re-review, a **permission-catalog audit** (every route checked against `requireLevelPermissions`), dependency audit |

---

## How it all snaps together

One delivery order, end to end, through this phase's pieces:

```
19:42  DoorDash-style aggregator POSTs /integrations/delivery/doordash/orders
         (HMAC-signed)  -> dedupe on (doordash, EXT-99131) -> takeaway order created
19:43  order.placed event -> aggregator's own webhook subscription delivers the ack
19:47  kitchen fires the course -> kitchen.ticket.created event ->
         printer outbox row -> ESC/POS adapter prints the chit
         (printer offline? row retries; the ticket on the KDS is unaffected)
20:05  payment captured: cash + 500 loyalty points redeemed ->
         loyalty_ledger row; check settled
04:00  EOD close -> per-tender summary -> accounting export scheduled
Morning: Maria's account shows +42 earned / -500 redeemed;
         the rate limiter logged (and slowed) 3,000 scrapes of the public
         status pages overnight; /ready stayed green.
```

Design decisions worth remembering:

1. **Everything outbound is the same notification shape.** Webhooks, SSE,
   printers — all deliver "entity X changed, go look" envelopes, never state
   dumps. One contract, many channels.
2. **Third-party failures are quarantined.** Outbox tables + retry workers
   mean a dead printer or a flaky aggregator endpoint costs queue latency,
   never a lost sale. This is the fire-and-forget doctrine from Phase 0
   applied to hardware.
3. **No card data, still.** Terminals add a handoff reference to the
   immutable ledger — the Phase 6 rule survives contact with real hardware.
4. **Idempotency is the integration currency.** Aggregator retries,
   event replays, offline oplogs — every boundary in this phase leans on the
   Phase 4 idempotency/dedupe discipline: the server accepts repeats, never
   duplicates.
