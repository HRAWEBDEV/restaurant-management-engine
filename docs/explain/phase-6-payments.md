# Phase 6 — Payments: settling money as a ledger

A guided tour of the planned Phase 6 data model, written for a programmer who
does not know restaurant management. Each table gets: what it is for, what
every field is for, and an example.

> **Status: planned, not yet built.** This explains the *design* captured in
> `docs/plan/06-payments.md`. Field details below are the design intent, not
> reviewed migration SQL yet.

**The restaurant problem it solves:** everything after "guest asks for the
check": take money in any combination the guest offers (card + cash, four
cards, a gift card and the rest in cash), record tips separately, undo
mistakes (void) and make things right (refund) without ever rewriting
history, keep the cash drawer honest (the till is counted against what the
ledger says should be in it), and roll the day up at close. The design idea
is the same one accountants use: **money movement is an immutable ledger** —
same principle as Phase 2's stock movements, applied to cash. This phase
completes the core POS loop: seat -> order -> fire -> bump -> **pay** ->
dirty -> clean.

Restaurant vocabulary you'll need: **tender** (the *kind* of money: cash,
card, mobile wallet, gift card...), **tip** (gratuity added by the guest on
top of the bill — belongs to the staff, not the house, which is why it's
recorded separately from sales), **float** (the cash a shift starts with so
the till can make change), **pay in/out** (cash added to/removed from the
drawer mid-shift — owner's bank drop, petty cash), **no sale** (open the
drawer without a sale — making change for a neighboring till), **over/short**
(the gap between counted cash and expected cash at close — "short" is the
theft/shrinkage signal), **EOD close** (end-of-day: reconcile the drawer,
snapshot the day's totals, declare the business day done).

## New conventions (Phase 6 specific — read once)

| Convention | Meaning |
| --- | --- |
| **Immutable ledger** | `payments` rows are never deleted and never edited — with **one sanctioned exception**: flipping `status` `captured -> voided` (with a reason). Every other correction is a *new refund row* pointing at the original. |
| **Tips are not sales** | `tip_amount` rides on the payment but never enters sales totals — only tender/tip reports. Tips flow to staff pools (Phase 7). |
| **No card data, ever** | Only a `processor_reference` (Stripe/terminal id) — a *pointer* to money that moved elsewhere. Card numbers/PANs never touch this database. |

---

## 1. `payments` — the immutable money ledger (the heart)

**What it is:** One row per money event: a charge ("$50 by card"), a refund
("-$50, refund of that charge"). Everything downstream — settlement, drawer
math, tender reports, tip pools — derives from these rows.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `checkId` (FK) | The Phase 4 check being paid — payments attach to *checks*, not orders, because splitting means several checks per order |
| `direction` enum `charge \| refund` | Which way the money moved |
| `parentPaymentId` (nullable self-FK) | **Refund linkage**: a refund points at the charge it undoes — the correction is a new row, never an edit |
| `tender` enum `cash \| card \| mobile \| gift \| house_account \| loyalty` | The kind of money. `loyalty` is *reserved* (the enum value exists now; redemption lands in Phase 9 so Phase 6 code never needs a migration for it) |
| `amount` (int > 0) | Minor units. Always positive — `direction` carries the sign |
| `tipAmount` (int, default 0) | The guest's gratuity on this payment. Separate column so it can be excluded from sales and included in tip reports/pools |
| `processorReference` (text, nullable) | External id for card/mobile transactions (the terminal/processor's reference). **Never card data** — a pointer, not a number |
| `status` enum `captured \| voided` | The one sanctioned mutable field: `captured -> voided` with a reason (auth still settling). A settled-then-refunded transaction stays `captured` with a refund child |
| `actorUserId` | Who took the money |
| `createdAt` **only** | No `updated_at` — append-only, like `domain_events`. Immutability is visible in the schema itself |

**Example:** check 2, $43.00, friends split:
`{ checkId: <C2>, direction: "charge", tender: "card", amount: 3000, tipAmount: 600, processorReference: "ch_1PD...", status: "captured" }` + `{ direction: "charge", tender: "cash", amount: 1300 }`.

**Settlement rule:** payments accumulate against a check until
`Σ charges − Σ refunds >= check total` -> `checks.status` flips to `paid`,
event `payment.check.settled` fires (Phase 3 turns the table dirty, Phase 4
can complete the order). **Partial** underpayment is fine while the check
stays open. **Cash overpayment** ($50 for a $43 bill) computes change due
($7) — change is *not* a ledger row; the drawer holds the netted amount and
the design documents that.

## 2. `cash_drawer_sessions` — the till's shift

**What it is:** Cash doesn't just exist — it lives in a physical drawer
someone is accountable for. A session opens with a float, takes the shift's
cash, and closes with a count vs. expectation.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy. **One open session per workspace** — one till active at a time |
| `openedBy` (user) | The cashier who owns the drawer this shift |
| `openingFloat` (int) | Cash placed in the drawer at open (e.g. $200) — the baseline all reconciliation subtracts |
| `openedAt` / `closedAt` | Shift bounds |
| `countedTotal` (int, nullable) | What the cashier physically counted at close |
| `expectedTotal` (int, nullable) | What the ledger says *should* be there (computed at close — formula below) |
| `overShort` (int, nullable) | `countedTotal − expectedTotal`. Positive = over, negative = short. The shrinkage signal managers act on |
| timestamps | trackChanges |

**The expectation formula** at close:
`expected = opening_float + cash charges − cash refunds ± pay_in/pay_out` —
pure ledger arithmetic, no clairvoyance.

**Example:** float $200, cash charges $840, one $15 cash refund, one $20 pay-out (bank drop) -> expected $1005; counted $995 -> `overShort: -1000` (short $10).

## 3. `cash_drawer_events` — drawer movements that aren't sales

**What it is:** Cash in/out that isn't a payment: the owner's bank drop, a
top-up of change, a no-sale drawer pop. These affect the drawer's expected
total, so they're ledger rows too.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `sessionId` (FK, cascade) | Which shift's drawer |
| `type` enum `pay_in \| pay_out \| no_sale` | `pay_in` add cash (float top-up), `pay_out` remove cash (bank drop, petty cash), `no_sale` open-without-movement (recorded because unexplained drawer opens are a theft pattern) |
| `amount` (int) | How much moved |
| `reason` | Why, mandatory |
| `actorUserId` | Who |
| `createdAt` | When |

**Example:** `{ sessionId: <S7>, type: "pay_out", amount: 5000, reason: "bank drop", actorUserId: <Priya> }`

## 4. `business_days` — the EOD close artifact

**What it is:** The rolled-up day. At close, the day's totals are snapshotted
per tender into this table — the artifact Phase 8 reports against and
accounting exports read.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `businessDate` (date) | **The business day, in the workspace timezone** — which calendar day a 1:30am sale belongs to is decided by Phase 0's `business_day_boundary` setting, not by the timestamp's UTC date. Unique `(workspace, business_date)` — one close per day |
| `openedAt` / `closedAt` | Wall-clock bounds of the business day |
| `totalsSnapshot` (jsonb) | Per-tender sums, order counts, tips — the frozen summary. Immutability is the point: the close is a *statement*, not a live query |
| timestamps | trackChanges |

**Closing rules:** refuses (or flags — an implementation decision to settle
and document) while checks or drawer sessions are still open — "close the
day" must not silently absorb an unsettled table.

**Example:** `{ businessDate: "2026-12-11", totalsSnapshot: { cash: 84000, card: 412000, mobile: 96000, gift: 8000, orders: 112, tips: 40200 } }`

---

## How it all snaps together

The full POS loop closing out (M7):

```
Check 2, $43.00 (Phase 4):
  charge card  $30.00 + $6.00 tip
  charge cash  $13.00                     (guest hands $50 -> change $37.00 returned)
  Σ charges (4300) >= check total -> checks.status = paid
    -> payment.check.settled
         -> Phase 3: table T12 -> dirty  (bussing next)
         -> Phase 4: all checks paid -> order #238 -> completed
Cash drawer session S7:
  float 20000 + cash charges 1300* + pay_out 5000 -> expected 16300
  counted 15800 -> overShort -500 (short $5.00; noted, maybe fine, maybe a pattern)
EOD close (04:00 boundary, workspace tz):
  refuses while table 9's check is still open -> flag/resolve -> close
  -> business_days row frozen; payment events feed Phase 7 tip pools
```

Design decisions worth remembering:

1. **Append-only, like every other ledger in this system.** Stock movements,
   table history, ticket transitions, payments — the same pattern: the truth
   is an insert-only sequence; corrections are rows, not edits. The single
   `captured -> voided` exception exists because card pre-auth settlement
   genuinely has a mutable moment, and it is *sanctioned, reason-carrying,
   audited*.
2. **Payments attach to checks, not orders.** Split checks are the whole
   point of checks; money follows the bill the guest was handed.
3. **Tips, tender, taxes, sales all live in separate columns/tables** —
   because staff, the register, the government, and the owner each need a
   different subtotal, and conflating them is how systems get audited.
4. **The processor is a Phase 9 problem.** This phase records money
   movement (`processor_reference` pointers only); card-present handoff and
   terminal integration ride on top without changing this ledger.
