# Phase 1 — Catalog: the "what we sell" backbone

A guided tour of the ten catalog schema files in `src/db/schemas/`, written for a
programmer who does not know restaurant management. Each table gets: what it is
for, what every field is for, and an example.

**The restaurant problem it solves:** before you can take a single order, you must
describe everything the restaurant sells — the menu. But a real POS menu is not a
flat list: items live in sections (categories), come in sizes (variants), have
choices (modifiers: toppings, spice level), are only sold at certain times
(breakfast menu), run out ("86'd"), get taxed differently (food vs. alcohol), and
are cooked at different places (grill vs. bar). Phase 1 builds the 10 tables that
model all of that. Every later phase (orders, kitchen, inventory, reports) reads
from these.

## Shared conventions (apply to every table — read once)

| Convention | Meaning |
| --- | --- |
| `id: uuid defaultRandom` | Primary key, generated server-side. Clients address things by id. |
| `workspaceId` | **Tenancy.** A "workspace" is one restaurant location (an org can have many). All catalog data is per-workspace — two locations of the same chain have separate menus. FK `cascade` → delete the workspace, its catalog goes with it. |
| `...trackChanges` | Adds `created_at` / `updated_at` (timestamptz, DB-managed). Never client-writable. |
| Money as **integer minor units** | Prices are stored in cents/pence (`1250` = $12.50). No floats — floats lose money over millions of rows. |
| **Signed deltas** | Variants/modifiers do not store absolute prices; they store *changes* to the item's base price (`+150` = add $1.50, `-50` = subtract $0.50). Final price = base + variant delta + modifier deltas, computed server-side and clamped to >= 0. The client never sends prices with an order. |
| Unique names per namespace | `(workspaceId, name)` for top-level tables, so "Desserts" cannot exist twice in one workspace but can exist in another. |
| Archive, don't delete | Rows referenced by (future) orders must stay in the DB; "delete" means `is_active = false`. |
| The 4 exported Zod schemas | `selectX` (DB rows -> API responses), `insertX` (create input — omits server-managed fields), `updateX` (only the mutable fields you may PATCH). `createSchemaFactory` generates them from the table so types cannot drift. |

---

## 1. `catalog_categories` — menu sections

**What it is:** The tabs/sections of the menu — "Starters", "Mains", "Desserts",
"Drinks". Items hang off categories; the POS displays categories in order, then
items inside them.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Which location's menu this section belongs to |
| `name` (varchar 100) | Display name, unique per workspace |
| `description` (text, nullable) | Optional blurb shown under the section |
| `position` (int, default 0) | **Sort key** — POS shows sections ordered by this (Starters=0, Mains=1, ...). `PATCH /reorder` shuffles these ints |
| `isActive` (bool, default true) | Archive flag — `DELETE` sets this false; archived items keep their `category_id` reference |
| `created_at`/`updated_at` | From trackChanges |

**Example:** `{ name: "Desserts", description: "Made in-house daily", position: 3, isActive: true }`

---

## 2. `tax_classes` — tax rate definitions

**What it is:** In most places different things are taxed differently — e.g. in
some US states food is 8.25% but alcohol 10%. An item points at a tax class; the
register uses it at checkout.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Per-location (tax rules vary by city) |
| `name` | "Food", "Alcohol", "Takeaway" — unique per workspace |
| `rate` (int) | **Basis points**, not percent: `825` = 8.25%, `1000` = 10%. Integer again — no float rounding |
| `isDefault` (bool, default false) | Fallback rate for items with no explicit tax class. **Partial unique index** enforces at most ONE default per workspace (`uniqueIndex ... where isDefault = true`) |
| timestamps | trackChanges |

**Example:** `{ name: "Food", rate: 825, isDefault: true }`, `{ name: "Alcohol", rate: 1000, isDefault: false }`

---

## 3. `kitchen_stations` — prep stations

**What it is:** A named place in the kitchen where an item gets prepared —
"Grill", "Fryer", "Salad bar", "Bar". When an order fires to the kitchen
(Phase 5), the item's `stationId` decides which station's screen it appears on.
Phase 1 is just the list; routing rules come later.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Per-location |
| `name` | "Grill" — unique per workspace |
| `position` | Display order on kitchen screens |
| timestamps | trackChanges |

**Example:** `{ name: "Grill", position: 0 }`, `{ name: "Bar", position: 2 }`

---

## 4. `menu_items` — the sellable thing (the heart of the phase)

**What it is:** One sellable entry: "Classic Burger". This is what customers
pick, what orders reference, what the 86 switch flips.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `categoryId` (nullable FK) | Which menu section. **Nullable with `set null`** — archive a category and its items survive as "uncategorized". Note: names are NOT unique per workspace (two sections can both sell "Fries"); items are addressed by id |
| `name` | Display name |
| `description` | Optional marketing text / allergen notes |
| `image` (text, nullable) | Path of an uploaded file under `static/workspaces/{id}/items/` (managed by `AssetStorage`; uploaded via `PUT .../image`, replaces + deletes the old file). Client sends multipart, never a string — hence omitted from `insertMenuItemSchema` |
| `basePrice` (int, >= 0) | Price in **minor units** (`1250` = $12.50). Starting point for all price math |
| `taxClassId` (nullable FK, `set null`) | Which tax class applies. **Null = use the workspace's default tax class** — so you create 50 food items without setting tax on each |
| `stationId` (nullable FK, `set null`) | Where this item is prepared — kitchen routing in Phase 5 |
| `isActive` (bool, default true) | Archive flag ("delete" sets this). Also hides from POS |
| `isSoldOut` (bool, default false) | The **86 switch**. "86" is restaurant slang for "we're out of it, stop selling it." POS greys the item out; ordering channels are notified via `catalog.item.sold_out` event |
| `soldOutUntil` (timestamptz, nullable) | Optional auto-expiry: "86 it until tomorrow's delivery" — after this timestamp it is automatically back. Read lazily (no cron); resolution just compares against `now()` |
| `position` | Sort order inside its category (indexed with `workspaceId` for the listing query) |
| timestamps | trackChanges |

**Example:** `{ name: "Classic Burger", basePrice: 1250, categoryId: <Mains>, taxClassId: null, stationId: <Grill>, isSoldOut: true, soldOutUntil: "2026-12-11T09:00:00Z" }` — out of stock until 9am tomorrow.

---

## 5. `item_variants` — sizes/flavors of one item

**What it is:** Named alternates of an item: "Small / Medium / Large",
"Mild / Spicy". Stores a *delta*, not a price — Medium = base + 0,
Large = base + 150.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `menuItemId` (FK, cascade) | Parent item. **No `workspaceId` needed** — tenancy rides on the parent item |
| `name` | "Large" — unique **per item** (`(menuItemId, name)`) |
| `priceDelta` (int, signed) | Added to `basePrice` at resolution. Negative is legal ("Kid's size" -300); resolved price clamped >= 0 at resolution time, never here |
| `isDefault` (bool, default false) | The variant assumed when an order says just "Burger" with no size. **At most one per item** (partial unique index, same trick as the tax default). An item with variants never loses its default — service enforces the transitions |
| `position` | Order the buttons appear |
| timestamps | trackChanges |

**Example:** Burger at base 1250: `Small, delta: -300, isDefault: false` · `Regular, delta: 0, isDefault: true` · `Large, delta: +150`

---

## 6. `modifier_groups` — a set of choices with rules

**What it is:** A named, **reusable** bundle of options: "Toppings (pick up to
5)", "Spice level (pick exactly 1)". Defined once per workspace and attached to
many items — that is why it is separate from items.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `name` | "Toppings" — unique per workspace |
| `minSelects` (int, default 0) | Minimum choices the customer must make. `0` = optional. **Also the "required" flag — `is_required` is derived (`minSelects > 0`), deliberately not stored** (no redundant column to drift out of sync) |
| `maxSelects` (int, nullable) | Maximum choices. **Null = unlimited.** Service rejects `min > max` with 409 |
| `isActive` (bool, default true) | Archived groups stay attached (rows remain referenceable); the composite menu read skips them |
| timestamps | trackChanges |

**Example:** `{ name: "Spice level", minSelects: 1, maxSelects: 1 }` — pick exactly one. `{ name: "Toppings", minSelects: 0, maxSelects: 5 }` — optional, up to 5.

---

## 7. `modifiers` — one option inside a group

**What it is:** A single selectable choice: "Extra Cheese (+$1)",
"No Onions (-$0.50)".

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `modifierGroupId` (FK, cascade) | Parent group; workspace scope rides on the group |
| `name` | "Extra Cheese" — unique per group |
| `priceDelta` (int, signed) | Additive at resolution. **Negative is a first-class case**: "No Onions" as a discount |
| `position` | Order in the group's UI |
| `isActive` (bool, default true) | Archive — stays referenceable by existing orders, hidden from new ones |
| timestamps | trackChanges |

**Example:** Inside "Toppings": `Extra Cheese +100` · `Bacon +200` · `No Onions -50` · `Extra Pickles 0`

---

## 8. `item_modifier_groups` — attach edge: item <-> group

**What it is:** A classic many-to-many join table: "this item offers these
groups, in this UI order." One "Toppings" group reused by Burger, Hotdog,
Pizza; one item with several groups (Toppings *and* Spice level).

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `menuItemId` (FK, cascade) | The item |
| `modifierGroupId` (FK, cascade) | The group. The attach service validates item and group belong to the **same workspace** |
| `position` | Which group shows first on the item's customization screen |
| timestamps | trackChanges |
| **Unique `(menuItemId, modifierGroupId)`** | Cannot attach the same group twice |

**Example:** `{ menuItemId: <Burger>, modifierGroupId: <Toppings>, position: 0 }`, `{ menuItemId: <Burger>, modifierGroupId: <Spice level>, position: 1 }`

---

## 9. `modifier_group_nesting` — group under group

**What it is:** Groups inside groups: pick the "Combo meal" modifier -> a nested
"Drink choice" group appears. This models conditional sub-choices (choose X, then
choose more about X).

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `parentGroupId` (FK, cascade) | The group whose selection reveals children |
| `childGroupId` (FK, cascade) | The revealed sub-group |
| `position` | Order among siblings |
| timestamps | trackChanges |
| **Unique `(parentGroupId, childGroupId)`** | No duplicate edges |

**Service-enforced rules** (not visible in the table, but part of the schema's
contract): depth <= 3 chains, a group cannot nest itself, and no cycles — all
rejected on write (409).

**Example:** `{ parentGroupId: <Combo meal>, childGroupId: <Drink choice>, position: 0 }` — choosing "Combo" reveals the drinks list.

---

## 10. `availability_windows` — when is this item orderable?

**What it is:** Recurring time windows: "Breakfast burrito: weekdays
06:00–11:00". An item with **no windows is always available**; an item with
windows is orderable only when *now* falls inside one.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `menuItemId` (FK, cascade) | Parent item (workspace scope rides on it) |
| `daysOfWeek` (int array) | Which weekdays, **0 = Sunday ... 6 = Saturday** (JS `Date.getDay()` convention). `[1,2,3,4,5]` = Mon–Fri |
| `startTime` / `endTime` (time) | Window bounds, interpreted in the **workspace's timezone** (from the workspace settings — a NYC window and a LA window use local clocks). If `endTime < startTime` it **wraps past midnight**: `22:00–02:00` on Friday = Friday night into Saturday small hours |
| `effectiveFrom` / `effectiveUntil` (date, nullable) | Optional **seasonal** scoping, inclusive both ends: "pumpkin latte, Oct 1 – Nov 30". Null = no seasonal limit |
| timestamps | trackChanges |

**Example:** `{ daysOfWeek: [1,2,3,4,5], startTime: "06:00", endTime: "11:00" }` — weekday breakfast. `{ daysOfWeek: [5], startTime: "22:00", endTime: "02:00" }` — Friday late-night menu.

---

## How it all snaps together

Order an item and the price/availability resolves like this:

```
Item: Classic Burger      basePrice 1250
Variant: Large             +150                      -> 1400
Modifiers: Extra Cheese   +100
           No Onions       -50                       -> 1450  (final, clamped >= 0)
Tax: item.taxClassId ?? workspace default tax class
Available? isActive && !(isSoldOut && soldOutUntil not passed)
           && now in some window (or no windows at all)
```

Two invariants worth remembering:

1. **The client never sends prices** — an order names ids (item, variant,
   modifiers); the server recomputes deterministically. This prevents a tampered
   client from ordering a $12 burger for a penny.
2. **Nothing is hard-deleted** once it could be referenced — an old order must
   still be able to say "it was *this* item at *this* tax rate", so everything
   archives via `isActive` and FKs are chosen to keep history safe (`set null`
   for category/tax/station so deleting those never destroys the item).
