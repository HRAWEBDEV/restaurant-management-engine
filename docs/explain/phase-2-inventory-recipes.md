# Phase 2 — Recipes & Inventory: "what dishes consume"

A guided tour of the planned Phase 2 data model, written for a programmer who
does not know restaurant management. Each table gets: what it is for, what
every field is for, and an example.

> **Status: planned, not yet built.** Unlike the Phase 1 doc
> (`phase-1-catalog-schemas.md`), which explains shipped schema files, this
> explains the *design* captured in `docs/plan/02-inventory-recipes.md` — the
> tables as the plan sketches them. Field details (nullability, defaults,
> indexes) below are the design intent, not reviewed migration SQL yet.

**The restaurant problem it solves:** Phase 1 modeled what the restaurant
*sells* — menu items, prices, choices. Phase 2 models what those dishes
*consume*. Every burger you sell is really 1 patty + 1 bun + 30g of sauce,
and those patties had to be bought from someone, stored, counted, and paid
for. This phase builds the plumbing for that: ingredients, unit math,
recipes (a bill of materials), suppliers, purchase orders, an append-only
stock ledger, physical counts, waste, and reorder levels. Later phases
consume it: orders (Phase 4) automatically deplete stock on every sale, and
reporting (Phase 8) computes food cost (COGS) from the same data.

## New conventions (Phase 2 specific — read once)

The Phase 1 conventions still apply (uuid PKs, `workspaceId` tenancy,
`trackChanges` timestamps, unique names per workspace, archive-don't-delete,
generated `selectX`/`insertX`/`updateX` Zod schemas — see the Phase 1 doc).
Phase 2 adds four of its own:

| Convention | Meaning |
| --- | --- |
| **The ledger is the truth** | There is no mutable `on_hand` ("how many do we have") column anywhere. On-hand stock is *computed*: the sum of all signed movement quantities in the ledger. This is event sourcing applied to inventory — you can reconstruct stock at any point in time and audit exactly where every gram went. |
| **Quantities are `numeric`, money is still integer minor units** | Amounts of *stuff* need decimals ("1.5 kg flour") so they use Postgres `numeric`. *Money* (`unit_cost`, `cost_per_base_unit`) stays integer minor units — no floats where money is concerned. |
| **Append-only movements** | A stock movement row is never updated or deleted. A mistake is fixed by writing an *opposite* movement with a reason — the history stays honest. |
| **Explicit unit math only** | A recipe line saying "2 kg flour" against an ingredient stored in grams only works if a `unit_conversions` row (`kg -> gram, factor 1000`) exists. No conversion row = validation error (409), never a silent guess. |

Restaurant vocabulary you'll need: **COGS** (cost of goods sold — what a dish
costs you to make), **par level** (the stock level you want to restock up to),
**reorder threshold** (the stock level that triggers ordering), **shrinkage /
variance** (the gap between what the ledger says you have and what's actually
on the shelf), **86** (Phase 1's sold-out switch — caused by running out of an
ingredient, which this phase makes visible).

---

## 1. `ingredients` — the things you buy and consume

**What it is:** The atomic unit of consumption: "Beef patty", "Brioche bun",
"Ketchup". Not sellable by themselves — recipes and stock movements reference
them. The Phase 2 counterpart of Phase 1's `menu_items`.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy — each location stocks its own ingredients |
| `name` | "Beef patty" — unique per workspace |
| `baseUnit` enum (`gram` / `ml` / `each`) | The canonical stock-keeping unit. Weight for solids, volume for liquids, pieces for countable items. Everything in the ledger is expressed in this unit |
| `costPerBaseUnit` (int minor units) | Last known cost per base unit ("each" patty = 150 = $1.50). Intentionally *last known* — actual cost history lives on purchase order lines; recipes *snapshot* it for costing |
| `supplierId` (nullable FK) | Who we usually buy this from. Nullable — some things are bought ad hoc |
| `isActive` (bool) | Archive flag — an ingredient referenced by past movements can't be hard-deleted |
| timestamps | trackChanges |

**Example:** `{ name: "Beef patty", baseUnit: "each", costPerBaseUnit: 150, supplierId: <Meat Co>, isActive: true }`

---

## 2. `unit_conversions` — explicit unit math

**What it is:** Named conversion factors so quantities can move between units:
recipes say "2 kg", the ledger says "grams", POs say "25 lb bags". A row per
known conversion; nothing is converted implicitly.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy — locations buy in different pack sizes |
| `fromUnit` / `toUnit` (varchar) | The edge: "kg" -> "gram". Stored as rows, not a formula table, so each workspace teaches the system exactly the conversions it uses |
| `factor` (numeric) | Multiply by this: kg -> gram = `1000`, lb -> gram = `453.592` |

**Example:** `{ fromUnit: "kg", toUnit: "gram", factor: 1000 }`. A recipe line
"2 kg flour" with no such row → 409, not a guess.

---

## 3. `recipes` — the bill of materials header

**What it is:** What one menu item is made of. A recipe is a *BOM*: the
header row says "this recipe is for the Classic Burger, produces 4 portions",
and its lines (`recipe_ingredients`) list the components. **Versioned** —
editing a recipe inserts a new row and flips `is_current`, so an order from
last month still costs out against last month's recipe.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `menuItemId` (FK, Phase 1) | The dish this recipe builds |
| `variantId` (FK, nullable) | Scope to one variant ("Double burger" gets its own recipe with 2 patties). **Null = applies to all variants** of the item |
| `version` (int) | Monotonic per (item, variant): v1, v2, v3... |
| `yieldQty` (numeric) | How many portions this batch produces — a recipe for a sauce might yield 20 portions from one batch; per-portion cost divides by this. Also handles yield loss ("10 portions of rice from this much raw rice") |
| `isCurrent` (bool) | Only one current version per (item, variant); the one costing and depletion use |
| timestamps | trackChanges |

**Example:** Classic Burger `v3, yieldQty: 4, isCurrent: true` — the line
items below describe one *batch* that makes 4 burgers.

---

## 4. `recipe_ingredients` — the BOM lines

**What it is:** One component row of a recipe: "4 beef patties".

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `recipeId` (FK, cascade) | Which recipe version this line belongs to |
| `ingredientId` (FK) | The component being consumed |
| `quantity` (numeric) | How much, in `unit` |
| `unit` (varchar) | The unit this line is written in ("each", "gram", "kg") — converted to the ingredient's base unit through `unit_conversions` when math happens |
| `wastePercent` (int) | Prep loss: burger patties shrink on the grill, vegetables get peeled. "5" means plan on consuming 5% more than the nominal quantity. Captures real-world kitchen loss in the cost math |

**Example:** `{ recipeId: <Burger v3>, ingredientId: <Beef patty>, quantity: 4, unit: "each", wastePercent: 5 }` plus `{ ingredientId: <Brioche bun>, quantity: 4, unit: "each", wastePercent: 0 }`.

---

## 5. `modifier_ingredient_links` — modifiers consume too

**What it is:** The Phase 1 "Extra Cheese" modifier costs $1 — but it also
*consumes* a slice of cheese. This table links modifiers to ingredients so
that modifier selections deplete stock, not just change price.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `modifierId` (FK, Phase 1) | The modifier (from `modifiers`) |
| `ingredientId` (FK) | What it consumes |
| `quantity` (numeric) + `unit` | How much — same unit conventions as recipe lines |

**Example:** "Extra Cheese" -> `{ ingredientId: <Cheddar slice>, quantity: 1, unit: "each" }`. Phase 4's depletion subscriber reads both recipes *and* these links when an order line lands.

---

## 6. `suppliers` — vendors

**What it is:** Who you buy from: "Meat Co", "Sysco", the farmers market.
Referenced by ingredients (usual source) and purchase orders (this order's source).

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `name` | Vendor name, unique per workspace |
| `email` / `phone` | Contact for ordering |
| `notes` (text) | Free-form: "Deliveries Tue/Fri, ask for Dana" |
| `isActive` | Archive flag |
| timestamps | trackChanges |

**Example:** `{ name: "Meat Co", email: "orders@meatco.example", phone: "+1-555-0100", notes: "Deliveries Tue/Fri", isActive: true }`

---

## 7. `purchase_orders` — buying stock

**What it is:** An order *to a supplier* (not to be confused with customer
orders, Phase 4): "buy 200 patties from Meat Co". Has a lifecycle, because
real procurement is a state machine.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `supplierId` (FK) | Who we're buying from |
| `status` enum | `draft` → `sent` → `received` → `closed`, plus `cancelled`. `received` is where stock enters the ledger; partial receives are allowed until `closed` |
| `expectedAt` (timestamptz, nullable) | When the delivery is due |
| `receivedAt` (timestamptz, nullable) | When it actually arrived |
| `reference` (varchar) | Your PO number / supplier confirmation code |
| timestamps | trackChanges |

**Example:** `{ supplierId: <Meat Co>, status: "sent", expectedAt: "2026-12-12T08:00:00Z", reference: "PO-0042" }`

---

## 8. `purchase_order_lines` — what a PO buys

**What it is:** The line items of a purchase order, carrying the *actual* paid
cost — this is where real cost history lives (vs. the ingredient's "last
known" cost).

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `purchaseOrderId` (FK, cascade) | Parent PO |
| `ingredientId` (FK) | What's being bought |
| `quantity` (numeric) + `unit` | How much was ordered |
| `unitCost` (int minor units) | The agreed per-unit price on this order — integer money again |
| `receivedQuantity` (numeric) | How much actually arrived (may differ from ordered; may be filled in progressively on partial receives) |

**Example:** `{ ingredientId: <Beef patty>, quantity: 200, unit: "each", unitCost: 145, receivedQuantity: 200 }` — receiving it writes a `receipt` movement of +200 into the ledger at this cost.

---

## 9. `stock_movements` — the append-only ledger (the heart)

**What it is:** Every change to stock, ever, as a signed row. This is the one
table the whole phase exists for — the "truth" everything else derives from.
Designed exactly like a financial ledger: insert-only, signed quantities,
provenance on every row.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `seq` (bigserial) | **Ordering key** — guaranteed chronological sequence, indexed with `(workspaceId, ingredientId)` for the balance query |
| `workspaceId` | Tenancy |
| `ingredientId` (FK) | What moved |
| `type` enum | Why it moved: `receipt` (stock arrived from a PO), `depletion` (consumed by a sale), `waste` (dropped/burned/expired), `count_adjustment` (reconciling a physical count), `manual_adjustment` (a human correction with a reason) |
| `quantity` (numeric, **signed**) | The delta, always in the ingredient's base unit. Positive adds stock, negative removes it. On-hand = SUM over the ledger |
| `unit` | The unit the quantity is expressed in |
| `unitCost` (int, nullable) | Cost at movement time when known (receipts carry it from the PO line; depletions snapshot the ingredient cost) |
| `sourceType` / `sourceId` | **Provenance**: what caused this row — a purchase order, an order line, a stock count, a waste entry. No anonymous stock changes |
| `actorUserId` | Who did it (for manual movements; system movements carry the acting context) |
| `reason` (text) | Mandatory for waste/adjustments: "dropped on floor", "delivery short-shipped" |

**Example:** `{ ingredientId: <Beef patty>, type: "receipt", quantity: +200, unitCost: 145, sourceType: "purchase_order", sourceId: <PO-0042> }` then `{ type: "waste", quantity: -6, reason: "dropped on floor" }`.

---

## 10. `stock_counts` + `stock_count_lines` — the physical audit

**What it is:** A *stock take*: the kitchen physically counts what's on the
shelf and the system reconciles against what the ledger says should be there.
Two tables — a header (who's counting, is it done) and a line per ingredient
counted.

**`stock_counts`:**

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy. **Unique open count per workspace** — you can't run two counts at once |
| `status` enum | `open` -> `completed` |
| timestamps | trackChanges |

**`stock_count_lines`:**

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `stockCountId` (FK, cascade) | Parent count |
| `ingredientId` (FK) | What was counted |
| `countedQuantity` (numeric) | The number the human found on the shelf |

**Completing a count does the math per line:** `theoretical = ledger balance`,
`variance = counted − theoretical`, and one `count_adjustment` movement is
written per line (with `sourceId` = the count's id) to true-up the ledger. The
variance *is* the shrinkage report.

**Example:** Ledger says 146 patties; count finds 143 -> one `count_adjustment` of −3. Now the ledger matches the shelf, and the −3 is on the record.

---

## 11. `par_levels` — when to reorder

**What it is:** The restock policy per ingredient: how much we *want* on the
shelf and the line where we order more. Powers `GET /workspace/inventory/stock?belowPar=true`.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `ingredientId` (FK) | One policy row per ingredient (unique) |
| `parQuantity` (numeric) | The stock level to restock **up to** — "keep 500 patties on hand" |
| `reorderThreshold` (numeric) | The stock level that triggers a reorder — "order more when under 150" |
| timestamps | trackChanges |

**Example:** `{ ingredientId: <Beef patty>, parQuantity: 500, reorderThreshold: 150 }` — on-hand 143 < 150, so the below-par report says: buy ~357 patties.

---

## How it all snaps together

A week in the life of a beef patty (base unit `each`):

```
Dec 12  receipt            +200   (PO-0042, unitCost 145)
Dec 15  depletion           -48   (48 burgers sold — wired by Phase 4)
Dec 16  waste                -6   ("dropped on floor")
Dec 17  count_adjustment     -3   (count found 143 vs theoretical 146)
                              ----
on hand (projection)        143   = SUM of the ledger
below par?  143 < reorderThreshold 150  -> order more
```

Recipe cost, same ledger-adjacent math:

```
Classic Burger recipe v3 (yield 4):
  4 x Beef patty   @ ~145 each  (+5% waste)   -> 609
  4 x Brioche bun  @ ~ 40 each                 -> 160
  120g secret sauce @ ~0.3/g                   ->  36
                                    per burger -> ~201  (~$2.01 COGS)
Sells for $12.50  ->  ~16% food cost, a healthy margin
```

Design decisions worth remembering:

1. **No mutable stock column.** On-hand is always a SUM over the ledger —
   like a bank balance derived from transactions, never a number someone
   overwrites. Mistakes are corrected by counter-movements with reasons, so
   the audit trail survives every error.
2. **Depletion is not wired here.** This phase builds the ledger and exposes
   `InventoryMovementsService.recordMovement(...)` as *the* single write seam.
   Phase 4's orders publish events; a subscriber translates each sold item
   into depletion movements through that seam. This phase deliberately ships
   without it.
3. **Recipes version, never overwrite.** When the chef switches to a cheaper
   bun, a new version row is inserted and `is_current` flips — last month's
   orders still cost out against last month's recipe (COGS accuracy for
   Phase 8 reporting).
4. **Units convert explicitly or fail loudly.** A "2 kg" recipe line against a
   gram-based ingredient needs a conversion row; without one it's a 409 —
   inventory math never guesses.
