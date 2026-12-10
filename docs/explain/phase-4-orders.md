# Phase 4 — Orders: the heart of the product

A guided tour of the planned Phase 4 data model, written for a programmer who
does not know restaurant management. Each table gets: what it is for, what
every field is for, and an example.

> **Status: planned, not yet built.** This explains the *design* captured in
> `docs/plan/04-orders.md` — the largest phase. Field details below are the
> design intent, not reviewed migration SQL yet.

**The restaurant problem it solves:** everything a POS (point-of-sale)
terminal does between "guests sit down" and "guests pay": create an order,
add items with all their size/choice selections, fire them to the kitchen in
courses, split the check when two friends each pay their share, apply
discounts, and void/comp mistakes — with three non-negotiables: **money is
never trusted from a client**, **two devices editing the same order never
silently overwrite each other**, and **a retry of the same tap never double-
charges**. When this lands, kitchen (Phase 5), payments (Phase 6), and
inventory depletion (Phase 2's ledger) all subscribe to its events.

Restaurant vocabulary you'll need: **check** (the bill presented to guests —
US usage; an order can be split into several checks), **coursing** (meals
arrive in rounds: appetizers, then mains, then desserts — each round is
"fired" to the kitchen separately), **void** (remove a line *before* the
kitchen made it — pure correction), **comp** (the food *was* made/served but
the guest doesn't pay — burnt pizza, service recovery; needs a reason and a
manager), **fire** (send an item/course to the kitchen displays), **seat
number** (which guest at the table ordered what, so "the check for seat 2"),
**server** (the waiter who owns the order for attribution/tips).

## New conventions (Phase 4 specific — read once)

Phase 0–3 conventions still apply (tenancy, permission middleware, audit +
events, integer minor units). Orders add:

| Convention | Meaning |
| --- | --- |
| **Snapshots are mandatory** | Line items copy the item/variant/modifier *names and prices at order time*. Renaming "Classic Burger" or raising its price later never mutates a placed order — what was sold is what was sold. |
| **Optimistic concurrency** | Every mutating request sends the order's `version`; the server rejects mismatches with 409 + the current row. No locks held across a POS conversation. |
| **Idempotency** | Mutating endpoints accept an `Idempotency-Key` header; the first execution stores its response, replays return the stored one — safe retries on flaky wifi, which a POS terminal has constantly. |
| **Never delete — status flips** | Voids and comps set `status`, keep the row, and record reason + actor. Sales history (and loss prevention) need the full story. |

---

## 1. `orders` — the check's parent object

**What it is:** One guest visit as a sellable container: table 12's dinner,
or a takeaway call-in. Carries the lifecycle state, the money totals (server
computed), and the concurrency version.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `orderNumber` (int) | Human label — "#238" on tickets and receipts. **Per-workspace sequence** (server-side counter, `SELECT ... FOR UPDATE` or insert-with-retry); never client-sent |
| `type` enum `dine_in \| takeaway \| delivery` | Dine-in requires a table; takeaway/delivery don't |
| `status` enum `draft \| open \| in_progress \| completed \| cancelled` | The lifecycle — machine below |
| `version` (int) | **Optimistic concurrency token** — every mutation increments it; requests carry the version they saw |
| `tableId` (nullable FK) | The Phase 3 table for dine-in |
| `customerName` / `customerPhone` (nullable) | Takeaway/delivery contact info (scope 43) |
| `publicToken` (uuid, nullable) | Random token for the **public status page** ("order #238: in the oven") served read-only to guests without auth (scope 44) |
| `serverUserId` (text) | Which waiter owns it — **set from the session, never the request body**; sales-by-server reports and tip attribution (Phase 7) read this |
| `notes` | "Gate is code 4482", allergies |
| `subtotal`, `taxTotal`, `discountTotal`, `serviceTotal`, `total` (all int minor units) | **Totals snapshot, server-computed** on every mutation. One place computes them (`computeOrderTotals`) |
| timestamps | trackChanges |

**The state machine:**

```
draft ──place──> open ──first course fired──> in_progress ──all checks paid──> completed
  │                │                                     │
  └──cancel────────┴─── cancel (only if no fired items) ───┘──> cancelled
```

`completed` is guarded: every check `paid` (or `voided`) and nothing unfired
— driven by Phase 6 payment events. Illegal transitions -> 409.

**Example:** `{ orderNumber: 238, type: "dine_in", status: "in_progress", version: 7, tableId: <T12>, serverUserId: <Dana>, subtotal: 8500, taxTotal: 701, total: 9201 }`

## 2. `order_line_items` — what was ordered, frozen at order time

**What it is:** One order row: "2x Classic Burger, Large, no onions, seat 3".
The snapshot-carrying heart of the phase.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `orderId` (FK, cascade) | Parent order |
| `menuItemId` (FK, Phase 1) | Link back to the catalog — for reporting joins, not for pricing |
| **snapshots:** `itemName`, `variantName`, `unitPrice`, `taxRate` | **Copies at order time.** `unitPrice` is the resolved base+variant price in minor units; `taxRate` the tax class's rate in basis points. Later catalog edits don't touch these |
| `quantity` (int > 0) | How many |
| `status` enum `placed \| fired \| voided \| comped` | `placed` -> `fired` when its course fires; `voided`/`comped` are terminal corrections that keep the row |
| `courseId` (nullable FK) | Which course this line belongs to — null = fire with the next course |
| `seatNumber` (int, nullable) | Which guest at the table — enables per-seat checks |
| `note` | "no pickles", "well done" |
| `voidedReason` / `compedReason` | Mandatory on the respective flips — the audit trail of every correction |
| timestamps | trackChanges |

**Example:** `{ orderId: <#238>, menuItemId: <Burger>, itemName: "Classic Burger", variantName: "Large", unitPrice: 1400, taxRate: 825, quantity: 2, status: "fired", courseId: <Mains>, seatNumber: 3 }`

## 3. `order_line_item_modifiers` — the chosen options, frozen too

**What it is:** The modifier selections on a line ("Extra Cheese", "No
Onions") — with their price effects copied at order time, same freeze rule.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `lineItemId` (FK, cascade) | Parent line |
| `modifierId` (FK, Phase 1) | Link back for depletion (Phase 2 modifier links) and reporting |
| **snapshots:** `name`, `priceDelta` | Copied at order time — a later price change on "Extra Cheese" doesn't rewrite history |

**Example:** `{ lineItemId: <line 5>, modifierId: <No Onions>, name: "No Onions", priceDelta: -50 }`

## 4. `courses` — firing rounds

**What it is:** A named round within one order: "Appetizers", "Mains".
Firing a course is the signal the kitchen lives on.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `orderId` (FK, cascade) | Parent order |
| `name` | "Round 2 — Mains" |
| `position` | Order of firing |
| `firedAt` (timestamptz, nullable) | Null = not yet fired; firing stamps it, flips the order to `in_progress`, and emits `order.course.fired` — which Phase 5 turns into tickets and Phase 2 turns into stock depletion |

**Example:** `{ orderId: <#238>, name: "Mains", position: 2, firedAt: "2026-12-11T19:31:00-05:00" }`

## 5. `checks` — the bill, splittable

**What it is:** The money-facing half of the order: what gets paid. Starts as
one check; friends split it into "Check 1" (seat 1) and "Check 2" (seats 2–4);
a bachelorette party splits six ways.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `orderId` (FK, cascade) | Parent order |
| `status` enum `open \| paid \| voided` | `paid` is the settlement flip (Phase 6 writes it and emits `payment.check.settled`); `voided` for abandoned checks |
| `name` | "Check 1" — the label on the receipt |
| totals snapshot (`subtotal`/`tax`/… like orders) | This check's slice, recomputed as items move in/out |

**Example:** `{ orderId: <#238>, name: "Check 2", status: "open", subtotal: 4300 }`

## 6. `check_line_items` — which line is on which check

**What it is:** The assignment table between line items and checks — the
thing split/merge/transfer actually moves.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `checkId` (FK, cascade) | Destination check |
| `lineItemId` (FK, **unique**) | One check per line — the pointer *is* the assignment |
| `addedAt` | When it moved there — movement history for the "who ended up with the $18 salad" argument |

**Example:** split moves line 5 from Check 1 to Check 2 -> one row update; the old assignment is history.

## 7. `order_discounts` — permission-gated price reductions

**What it is:** A discount on the whole order or one check: "10% off",
"$5 off the birthday check".

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `orderId` / `checkId` (one required) | Scope — order-level hits every check proportionally; check-level just one |
| `type` enum `percent \| amount` | How `value` is interpreted |
| `value` (int) | `percent` -> **basis points** (1000 = 10%); `amount` -> minor units (500 = $5) |
| `reason` | Mandatory — "manager comp", "happy hour" |
| `approvedByUserId` | Which manager OK'd it — discounts are the classic employee-theft vector, so they're attributed and capped (never below $0 subtotal) |
| `createdAt` | When |

**Example:** `{ checkId: <Check 2>, type: "percent", value: 1000, reason: "Manager: late food", approvedByUserId: <Priya> }`

## 8. `idempotency_keys` — safe retries

**What it is:** The persistence behind the `Idempotency-Key` header: the
first execution of a mutation stores a fingerprint + its response; replays
return the stored response instead of re-executing.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `key` (varchar) | The client-supplied header value — **unique with workspace** `(workspace_id, key)` |
| `requestHash` | Fingerprint of the request body — same key + different body -> 409 (a key means *this* operation, not "whatever comes next") |
| `responseStatus` / `responseBody` (jsonb) | The stored outcome, replayed verbatim |
| timestamps | trackChanges |

**Example:** wifi drops mid-"add burger"; the POS retries with the same key -> the stored "added line 5" response, not a second burger.

---

## How it all snaps together

Table 12, party of 4, one order's life:

```
create (draft, v1) -> place with table (open, v2) -> add items (v3, prices resolved server-side
  from catalog snapshots) -> add "Mains" course -> fire it:
    lines -> fired, order -> in_progress, event order.course.fired ->
      Phase 5: grill ticket appears;  Phase 2: patties deplete (idempotent by event id)
burger burnt -> comp line (reason "burnt", comped, manager-approved)   <- row stays
friends split: Check 1 (seat 1), Check 2 (seats 2-4) -> lines re-pointed
$5-off discount on Check 2 (reason, approver)
totals after every mutation, integer math, banker's rounding, capped discounts:
  subtotal = Σ(unit_price + Σ modifier deltas) x qty
  total    = subtotal - discount + tax + service charge
Phase 6 pays both checks -> payment.check.settled -> checks paid -> order completed
```

Design decisions worth remembering:

1. **The client never sends money.** Order requests name ids; the server
   resolves prices from the catalog and computes totals in one pure,
   exhaustively-tested function. A tampered POS can order — it can't price.
2. **Snapshots freeze the past.** Menu edits are routine; placed orders are
   history. Every line keeps the names/prices/rates it was sold at, and
   Phase 8 reports COGS against the recipe version *in effect at sale time*.
3. **Voids and comps are visible, never destructive.** Correcting an order
   keeps the row, flips status, records reason + actor + approver. Loss
   prevention reads exactly this trail.
4. **Concurrency and retry are data-model features, not afterthoughts.** The
   `version` column and the `idempotency_keys` table are what make a POS
   usable on real restaurant wifi.
