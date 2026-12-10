# Phase 8 — Reporting: numbers the owner reads

A guided tour of the planned Phase 8 design, written for a programmer who
does not know restaurant management. This phase is different from the others:
**it adds no tables** — it is the read-only projection layer over everything
Phases 1–7 wrote. So instead of tables, each *report* gets: what question it
answers, what it is derived from, and an example.

> **Status: planned, not yet built.** This explains the design captured in
> `docs/plan/08-reporting.md`. Derivations below are the design intent, not
> shipped SQL yet.

**The restaurant problem it solves:** the owner's questions, answered from
data that already exists: *Are we making money?* (sales, COGS, labor %).
*Which dishes earn their menu spot?* (menu engineering). *Where does product
leak?* (waste, variance, discounts). *Why are Friday tables slow?* (turn
times, ticket times). Reports are deliberately **last** in the build order so
they're written against real event streams and real ledgers instead of
guessed shapes.

Restaurant vocabulary you'll need: **net sales** (revenue minus discounts —
tax and tips excluded, they're not the house's money), **COGS** (cost of
goods sold — what the food you sold cost you; ~30% is typical), **food cost
%** (COGS ÷ sales), **labor %** (labor cost ÷ net sales; ~30% is the alarm
line), **prime cost** (COGS + labor; ~60% is the classic target),
**contribution margin** (price − COGS per item), **menu engineering** (the
popularity × margin quadrant method for deciding what to keep, promote, fix,
or kill), **theoretical vs actual usage** (recipes say Friday should have
used 96 patties; the ledger says 101 — the gap is shrinkage).

## The approach (why no new tables)

1. **SQL aggregates first.** A read-only `ReportsService` with one internal
   method per report, explicit joins (house style — no `db.query.*`
   relations), every query parameterized by `(workspace_id, from, to)`.
2. **Materialize only where it hurts.** If a list page gets slow, add a
   materialized view refreshed on EOD close (the natural hook from Phase 6)
   or a projection table rebuilt from `domain_events`. No speculative
   pre-building.
3. **Every derivation is documented** (the table below is the contract) so a
   future event-sourced rebuild matches the SQL exactly.

All reports share one endpoint shape:
`GET /workspace/reports/{report}?from=&to=&granularity=day|shift|hour` ->
`{ report, range, granularity, rows: [...], totals }`, permission `report:read`,
unknown report -> 404, bad range -> 400. The shared `businessDayRange(workspace,
from, to)` helper is the **single source of timezone math** — workspace
timezone + business-day boundary + DST correctness live in exactly one place.

---

## The report catalog

### 1. Sales by item / category / period — the core sales set

**Question:** "What did we sell and for how much?"
**Derivation:** `order_line_items` (status not `voided`/`comped`) joined to
`orders` + `menu_items`, grouped by item/category/day-part. Revenue = line
totals *including* variant/modifier deltas, *excluding* tax and tips.
**Example:** "Classic Burger: 214 sold, $2,996.00 gross, 8.9% of sales — your #2 item."

### 2. Sales by server

**Question:** "Who sells the most?"
**Derivation:** group by `orders.server_user_id` (Phase 4 attribution).
**Example:** "Dana: $1,840 across 38 covers, avg check $48.42 — highest avg of the floor."

### 3. Tenders summary

**Question:** "How did guests pay?"
**Derivation:** `payments` grouped by `tender` and `direction`
(refunds subtracted); **tips reported separately** — they're staff money.
**Example:** "Card $3,120 − $45 refunds, cash $840, gift $80; tips $402 (not sales)."

### 4. Food cost / COGS

**Question:** "What did the food we sold cost us?"
**Derivation:** over sold items, `recipe_ingredients.quantity ×
ingredient.cost_per_base_unit` — **at the recipe version current at sale
time** (Phase 2's versioning exists precisely so this join is honest).
**Example:** "COGS Friday $1,236 on $4,120 net sales = 30% — on target."

### 5. Labor cost %

**Question:** "Are we overstaffed?"
**Derivation:** Phase 7's `LaborCostService` output ÷ net sales per business
day. **Example:** "$735 labor ÷ $4,120 = 17.8% — healthy for a Friday."

### 6. Menu engineering matrix

**Question:** "Which items deserve their menu spot?"
**Derivation:** per item, popularity (units sold vs the average) × margin
(price − COGS) -> four quadrants, each with its management action:

| | Popular | Unpopular |
| --- | --- | --- |
| **High margin** | **Stars** — protect, feature | **Puzzles** — reposition/price or kill |
| **Low margin** | **Plowhorses** — raise price or cut cost | **Dogs** — remove |

**Example:** "Burgers are a Star (popular, 78% margin). Onion soup is a Dog
(11 sold, 52% margin) — candidate for removal."

### 7. Waste & variance

**Question:** "Where does product leak?"
**Derivation:** `waste` movements (recorded, with reasons) + **theoretical
usage** (recipes × sales) vs **actual usage** (the movement ledger) per
ingredient. **Example:** "Patties: theoretical 96, ledger 101, variance 5
(5.2%) — plus 3 recorded as dropped. Watch the grill line."

### 8. Table turn time

**Question:** "Are tables stuck?"
**Derivation:** Phase 3's `table_state_history` — `seated -> free` spans per
table per day; also exposes where the time went (seated->ordered vs
bill->dirty). **Example:** "Patio turns in 68m avg; Main Hall 104m — the
bill-request-to-dirty gap is 22m, servers are slow dropping checks."

### 9. Ticket times

**Question:** "Is the kitchen fast, and where does it slow down?"
**Derivation:** Phase 5's `ticket_item_transitions` — `queued -> ready` spans
per station/item/time-of-day. **Example:** "Grill averages 9m at 19:00–21:00
peak vs 6m off-peak; consider a second grill cook on Fridays."

### 10. Discount / void / comp summary

**Question:** "Who is giving away the house?" — the loss-prevention view.
**Derivation:** `order_discounts` + `voided`/`comped` line statuses, grouped
by actor and reason code. **Example:** "Comp ratio 1.8% overall, but Alex
comps 4.6% of his own orders — every comp carries his name and a reason;
review warranted."

---

## How it all snaps together

A seeded golden-number Friday (exactly what the tests build):

```
Net sales         $4,120.00   (line revenue − $118 discounts; no tax, no tips)
COGS             $1,236.00   (30.0%)  ┐
Labor              $735.00   (17.8%)  ├ prime cost 47.8% — healthy
Waste recorded     $18.40            ┘
Tenders: card 3,120 − 45 refunds / cash 840 / gift 80 / tips 402 separate
Menu:  Burger = star; Soup = dog; Patio turns 68m; Grill peak 9m
One endpoint family, one permission, one timezone helper behind them all.
```

Design decisions worth remembering:

1. **Projections never write back.** Reporting touches no domain table and
   no `ActivityLogger` — it is a pure read layer. If a report needs to
   change a domain, the design is wrong.
2. **The ledgers were built for this.** Phase 2 stock movements, Phase 3
   table history, Phase 5 transitions, Phase 6 payments — each earlier phase
   paid the append-only tax so reporting could be a subtraction over
   recorded history instead of instrumentation afterthought.
3. **Recipe versioning is a reporting feature.** "COGS at the recipe version
   in effect at sale time" is only possible because Phase 2 refused to
   overwrite recipes; this is why.
4. **One timezone helper, tested across DST.** Business-day boundaries decide
   which day *every* row belongs to; centralizing that math (and testing the
   spring-forward night) prevents the classic "reports drift by an hour
   twice a year" bug.
