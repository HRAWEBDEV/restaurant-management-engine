# Phase 0 — Foundations: the machinery every domain stands on

A guided tour of the platform hardening layer — the tenant middlewares, the
permission catalog, the domain events scaffold, and the workspace money-time
settings — plus its three shipped tables in `src/db/schemas/`. Written for a
programmer who does not know restaurant management.

> **Status: complete (built).** Unlike the planned-phase docs, this one
> describes shipped code: the schemas in `src/db/schemas/domainEvents.ts`,
> `webhookSubscriptions.ts`, `webhookDeliveries.ts`, the settings columns on
> `workspaces.ts`, and the machinery in `src/middlewares/`,
> `src/utils/roles-permissions/`, and `src/events/`.

**The problem it solves:** this is not a restaurant phase — it is the platform
phase. Every operational domain that follows (catalog, floor, orders, kitchen,
payments, staff, reporting) needs the same four questions answered before any
endpoint can exist: *who are you* (session), *which restaurant location are you
acting in* (tenancy), *are you allowed to do this* (permissions), and *who
needs to be told about it afterwards* (audit + events). Phase 0 hardens that
machinery once so Phases 1–9 only declare their vocabulary and build business
logic on a fixed pipeline. It also pays down known debt: missing indexes, an
at-least-one-owner rule, and per-location money/time settings.

## The machinery (no tables — but every later phase assumes it)

### 1. Three mount zones

Every route in `src/v1/api/index.ts` lands in one of three zones, and the
order of `use(...)` lines in that file is what creates them:

| Zone | Position | What resolves identity |
| --- | --- | --- |
| **Public** | before `authMiddleware` | nothing — auth routes, health, docs, the future public takeaway status page |
| **Organization-scoped** | between the two tenant middlewares | session + `x-organization-id` header -> `organizationMemberMiddleware` sets the caller's org membership row |
| **Workspace-scoped** | after both tenant middlewares | session + `x-workspace-id` header -> `workspaceRoleMiddleware` sets the caller's workspace role (org owners count as workspace `admin` implicitly) |

The zone order matters: the workspace middleware reads the membership row the
organization middleware set. Handlers in the workspace zone read their tenant
via `requireWorkspaceContext(c)` — it throws `ForbiddenError` if the middleware
never ran — and any route with an organization **path param** must verify it
matches the header organization (mismatch -> 403).

### 2. The permission catalog

Permissions are namespaced strings (`catalog:item:update`,
`payment:refund`), declared per role in `src/utils/roles-permissions/`. The
whole vocabulary for all eight domains is pre-declared in
`domainPermissions.ts` — no phase invents ad-hoc strings; it just starts
granting them. Two rules are absolute:

- Roles come **only** from membership rows the middlewares resolved — never
  from the request body. A client saying "I'm an admin" is meaningless.
- Checks go through `checkLevelPermissions(...)` / the declarative
  `requireLevelPermissions({ level, permission })` route middleware, at
  organization, workspace, or `organizationWorkspace` level (either grants).

### 3. Test factories

Shared helpers create `{ user, organization, workspace, organizationMember,
workspaceMember, cookieJar }` in one call, so every domain test arranges
tenancy + an authenticated request without boilerplate.

### 4. Debt pay-down

Six missing indexes (org members by user, invitations by email+status and
inviter, workspaces by organization, workspace members by workspace and by
organization), plus the **at-least-one-owner invariant**: demoting or removing
an organization's only owner raises `ConflictError` inside the mutation's
transaction.

---

## 5. `domain_events` — the machine notification log (the heart)

**What it is:** An append-only, DB-persisted feed of *operational* state
changes. Every catalog mutation, and every future order/kitchen/payment
mutation, writes one row on the mutation's own transaction, then dispatches it
after commit. Channels (SSE, webhooks) fan out from it. This is the backbone
of "kitchen display updates when an order fires" and "POS greys out the 86'd
item" — no client polls every table; they follow the event stream.

| Field | Purpose |
| --- | --- |
| `seq` (bigserial, PK) | **The identity.** Monotonic sequence number — the cursor clients reconnect from (`since=seq` / SSE `Last-Event-ID`) and the number every envelope carries |
| `organizationId` (uuid FK, cascade) | Which organization — cascade-deleted with it |
| `workspaceId` (uuid FK, cascade, NOT NULL) | Which location. Every *operational* event is workspace-scoped; org-level changes (member added, settings) stay audit-only — that's why this is NOT NULL |
| `type` (varchar 64) | Dotted lowercase `domain.entity.action` — `catalog.item.sold_out`, `order.course.fired`. The legal strings live in a typed registry (`src/events/eventTypes.ts`) so a typo is a compile error |
| `payload` (jsonb) | **Notification-only**: the entity id keyed per entity (`{ itemId }`), never the state itself. Consumers refetch through normal GET endpoints ("notify-then-fetch") — payloads stay stable, no API response shapes get mirrored into events |
| `actorUserId` (text FK, `set null`) | Who did it. Text because Better Auth user ids are text. Nullable — a system process can be the actor |
| `occurredAt` (timestamptz) | When. Server-stamped |
| no `trackChanges` | Deliberate: append-only means no `updated_at` — rows are never updated, ever |

**Indexes:** `(workspace_id, seq)` — the workspace feed in order;
`(type, seq)` — per-type reads ("all sold-out events").

**The lifecycle:** mutation transaction writes its audit row (below) + the
event row -> commit -> `dispatch(event)` on the in-process bus -> SSE registry
fans out to connected clients + webhook enqueue inserts delivery rows. The bus
is fire-and-forget: a throwing consumer is logged and never fails the
mutation. Rollback of the transaction removes the event row with it — an event
for a change that never happened can't exist.

**Example:** chef 86s the burger -> one transaction writes the `menu_items`
update, the `catalog.item.updated` audit row, and a
`{ type: "catalog.item.sold_out", payload: { itemId } }` event row; after
commit, SSE pushes `{ seq, type, payload }` to the POS client, which greys
the item out.

### The audit twin: `activity_logs`

Every mutation writes **both**, on the same transaction, with no shared code
path:

| | `activity_logs` (audit) | `domain_events` (events) |
| --- | --- | --- |
| Audience | humans — the back-office feed | machines — SSE clients, webhooks |
| Content | entity, action, actor, timestamped **diff of changed fields**, rendered summary | entity id only |
| Coverage | *every* state change, including org-level config | *operational* entities only |

The feed endpoint `GET /workspace/activity` (workspace-scoped, cursor
paginated via `before=`, filters `entityType`/`entityId`) is the read path
that answers "who changed it and what moved" — the event only says *what
changed*.

---

## 6. `webhook_subscriptions` — outbound event endpoints

**What it is:** A workspace registering "POST my events to this URL" — e.g.
the delivery aggregator, or the owner's analytics box. Managed under the
`webhook:manage` permission (admin-granted).

| Field | Purpose |
| --- | --- |
| `id` / `workspaceId` | PK / tenancy (subscriptions are per-location) |
| `url` (text) | The http(s) target the delivery worker POSTs envelopes to |
| `secretEncrypted` (text) | AES-256-GCM ciphertext (`iv:authTag:ciphertext`, base64 segments). **Encrypted, not hashed** — the worker needs the plaintext to *sign* deliveries, and you can't sign with a hash. Never appears in any API response; the plaintext secret is returned **exactly once, on create** |
| `eventTypes` (jsonb, string[]) | Filter — only these event types deliver. **Empty = all events.** Validated against the typed registry at the route layer |
| `isActive` (bool) | Pause a subscription without deleting it (and its delivery history) |
| timestamps | trackChanges |

**Example:** `{ url: "https://aggregator.example/hooks/rm", eventTypes: ["order.placed", "order.completed"], isActive: true }` — the signing secret is shown once and stored encrypted.

## 7. `webhook_deliveries` — the delivery queue (the queue *is* a table)

**What it is:** One row per (subscription, event) pair that must reach a
subscriber, tracked through retries to delivery or dead-letter. Chosen over an
external queue (no Redis, no RabbitMQ) deliberately: Postgres *is* the queue —
a worker polls the table (~5s) and the post-commit bus pokes it for low
latency.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `subscriptionId` (FK, cascade) | Which subscription this delivery serves |
| `eventSeq` (bigint FK -> `domain_events.seq`) | Which event. **Unique `(subscriptionId, eventSeq)`** — enqueue is idempotent (event replays never duplicate rows) and redelivery never double-inserts |
| `status` enum `pending \| delivered \| dead_letter` | Lifecycle. Unlike `domain_events`, this table is **mutable by design** — retries advance it |
| `attempts` (int) | 0..5 — dead-letter after the 5th failure |
| `nextAttemptAt` (timestamptz) | When the worker may try again; the retry ladder is ~1m / 5m / 30m / 2h |
| `lastAttemptAt` / `lastResponseCode` / `lastError` | Forensics for the delivery listing screen ("your endpoint returned 500") |
| `deliveredAt` (timestamptz, nullable) | Success stamp |
| timestamps | trackChanges |

**Indexes:** the due-batch scan `(status, nextAttemptAt)` — the poller's
query; the per-subscription listing `(subscription_id, event_seq desc)`.

**The wire format:** the worker POSTs the same envelope SSE clients receive —
`{ id: seq, type, workspaceId, occurredAt, payload }` — signed with
`X-RM-Signature: t=<unix>,v1=<hex hmac-sha256>` computed over
`timestamp.body` with the subscription secret (decrypted in memory). The
timestamp lets receivers defeat replay attacks. Stuck deliveries are
manually redeliverable via `POST /workspace/webhooks/{id}/deliveries/{deliveryId}/redeliver`.

**Example:** the `order.placed` event (seq 482) matches 2 active
subscriptions -> 2 `pending` rows inserted post-commit -> worker POSTs both;
one returns 200 (`delivered`), the other times out -> `attempts: 1,
nextAttemptAt: +1m` -> succeeds on retry.

### The sibling channel: SSE

`GET /workspace/events` streams the same envelopes live over server-sent
events, with cursor reconnect: a client that drops and comes back sends
`since=<last seq seen>` (or `Last-Event-ID`) and receives everything it
missed. SSE is the in-app channel (POS, KDS, dashboards); webhooks are the
leave-the-building channel.

---

## 8. Workspace money-time settings (columns on `workspaces`)

**What it is:** Phase 0's last piece — three columns that every later phase
reads instead of hardcoding. No separate settings table; they ride on
`workspaces` (editable via `PATCH /workspaces/{id}` under
`workspace:update`, diffed into the audit row).

| Column | Purpose |
| --- | --- |
| `currency` (varchar 3, default `"USD"`) | ISO-4217 alphabetic code, validated as 3 uppercase letters — display and reporting currency for everything this location sells |
| `timezone` (varchar 64, default `"UTC"`) | IANA name (`"America/New_York"`), validated by making `Intl.DateTimeFormat` accept it — Phase 1's availability windows and Phases 6/8's business days interpret local time through this |
| `businessDayBoundary` (varchar 5, default `"00:00"`) | `"HH:MM"`, regex-validated. **The local time-of-day a business day rolls over.** Restaurant days do not end at midnight: a bar open until 2am wants the 1:30am sale on *Friday's* report, so it sets the boundary to `"04:00"` |

**Example:** `{ currency: "EUR", timezone: "Europe/Paris", businessDayBoundary: "05:00" }` — a Paris bistro whose Saturday night runs past midnight: everything until 4:59am belongs to Saturday's business day.

---

## How it all snaps together

One mutation, end to end — a manager renames a menu category:

```
PATCH /workspace/catalog/categories/{id}        (workspace zone: session + header + permission)
  └─ one transaction:
       ├─ update the catalog_categories row
       ├─ insert activity_logs row          (human: "renamed 'Deserts' -> 'Desserts'")
       └─ insert domain_events row          (machine: { seq: 493, type: "catalog.category.updated",
                                                    payload: { categoryId } })
  └─ commit
       └─ post-commit bus dispatch (fire-and-forget):
            ├─ SSE registry -> connected back-office clients refetch the category
            └─ webhook enqueue -> one pending delivery per matching active subscription
                 └─ worker (~5s): signed POST, retry ladder, dead-letter after 5
```

Design decisions worth remembering:

1. **Audit and events are twins, not alternatives.** Audit is the
   human-readable who/what/diff, always written; events are the
   machine-readable *what changed* for operational entities. Same
   transaction, separate code paths.
2. **Notify-then-fetch.** Payloads carry ids, never state — clients refetch
   through normal GETs. Event shapes stay stable even as API shapes evolve,
   and each client (POS, KDS, dashboard) applies its own consume policy.
3. **Fire-and-forget channels.** SSE fan-out and webhook enqueue run
   post-commit and can never fail a mutation. A broken third-party endpoint
   costs retries, not lost orders.
4. **Postgres is the queue.** No external broker: `webhook_deliveries` rows +
   a polling worker give durable, retryable, dead-letterable delivery with
   one less moving part to operate.
