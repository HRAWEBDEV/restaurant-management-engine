# Phase 3 — Floor: the dining room as data

A guided tour of the planned Phase 3 data model, written for a programmer who
does not know restaurant management. Each table gets: what it is for, what
every field is for, and an example.

> **Status: planned, not yet built.** This explains the *design* captured in
> `docs/plan/03-floor.md` — the tables as the plan sketches them. Field
> details (nullability, defaults, indexes) below are the design intent, not
> reviewed migration SQL yet.

**The restaurant problem it solves:** before a single order can exist, guests
need somewhere to sit. This phase models the physical room: sections ("Patio",
"Main Hall", "Bar Area"), tables with a **live state** that answers "can I
seat this party there?", a saved layout (the floor plan the host-stand screen
draws), and reservations. Orders (Phase 4) attach to tables; the table state
is then *driven* by order and payment events — seat -> order -> pay -> dirty
-> clean. Depends only on Phase 0, so it can be built in parallel with
catalog/inventory.

Restaurant vocabulary you'll need: **host stand** (where staff greet and seat
guests), **walk-in** (a party with no reservation), **party size** (how many
guests), **no-show** (booked, never came), **bussing** (clearing and wiping a
table after guests leave), **turn** (one occupancy cycle of a table),
**turn time** (how long a turn took — a key efficiency metric), **expediting**
on the floor is the host managing the wait list.

---

## 1. `sections` — areas of the room

**What it is:** Grouping for the floor plan: "Patio", "Bar", "Main Hall".
Purely organizational — tables belong to one section; the grid read renders
sections in order with their tables inside.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy — each location has its own room shape |
| `name` | "Patio" — unique per workspace |
| `position` (int) | Sort key for grid rendering |
| `isActive` | Archive flag (delete = archive, per house convention) |
| timestamps | trackChanges |

**Example:** `{ name: "Patio", position: 1, isActive: true }`

## 2. `tables` — a physical table with a live state

**What it is:** The seatable unit — "T12". Carries the **state machine**, the
layout coordinates for the floor-plan UI, and the merge pointer.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `sectionId` (nullable FK) | Which area — nullable (a table can be uncategorized), and archiving a section must not destroy tables (`set null`) |
| `name` / `number` (varchar, unique per workspace) | Display label — "T12", "Booth 3" |
| `seatCount` (int > 0) | Capacity — seating a party of 6 at a 4-top is the capacity warning below |
| `state` enum `free \| seated \| ordered \| bill_requested \| dirty` | **The live state** — see the machine below |
| `posX` / `posY` (ints) | Layout coordinates — where the floor-plan UI draws this table. Saved in bulk via `PUT /workspace/floor/layout` |
| `mergedIntoId` (self-FK, nullable) | **Merge pointer**: when two tables get pushed together for a big party, child tables point at the parent (see merge/split) |
| `isActive` | Archive flag |
| timestamps | trackChanges |

**The state machine:**

```
free ──seat──> seated ──first order placed──> ordered ──bill requested──> bill_requested
  ^                                                                           │
  │                                                    payment settled (Ph 6) │
  │                                                                           v
  └──────────────────── bussed/cleaned ───────────────────────────────────── dirty
```

| State | Meaning |
| --- | --- |
| `free` | Clean, ready for guests |
| `seated` | Guests at the table, nothing ordered yet |
| `ordered` | Order placed (kitchen working) |
| `bill_requested` | Guests asked for the check — server priority |
| `dirty` | Paid and left; needs bussing -> cleaned -> back to `free` |

Rules: transitions go through routes (`POST .../tables/{id}/state { to,
reason }`) or arrive as events (`order.placed` -> `ordered`,
`payment.check.settled` -> `dirty`); the service validates legality — illegal
transition -> 409. One sanctioned exception: `seated -> free` is a **walk-out**
(guests left without ordering/paying) — allowed only with a reason and
permission, because it's also the classic theft cover story.

**Example:** `{ name: "T12", sectionId: <Main Hall>, seatCount: 4, state: "bill_requested", posX: 240, posY: 180 }`

## 3. `table_state_history` — the transition log

**What it is:** Append-only, one row per state change — the floor's
equivalent of the stock ledger. It exists because the current state answers
"what's happening now" but reporting needs "what happened all night":
turn-time (scope 25) is computed as `seated -> free` spans per table per day.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `tableId` (FK) | Which table |
| `fromState` / `toState` | The transition |
| `reason` | Why — mandatory on the exceptional edges (walk-out), useful everywhere |
| `actorUserId` | Who (or the event that) caused it |
| `orderId` (nullable) | The order involved, when there is one (`seated -> ordered`, settled) |
| `createdAt` | When — the timing data reports are made of |

**Example:** `{ tableId: <T12>, fromState: "seated", toState: "ordered", orderId: <#238>, actorUserId: <Dana> }`

### Merge / split

A party of 8 wants two 4-tops pushed together:

- **Merge:** set `mergedIntoId` on the child tables. The parent keeps its own
  row; children must be `free` (or share the same order). Merged children are
  hidden from the floor grid and cannot be seated — the parent represents
  the party.
- **Split:** clear the pointers. Both operations write history rows with
  reasons, so the occupancy timeline stays truthful.

## 4. `reservations` — bookings

**What it is:** A future party: "Maria, 6 people, Friday 19:00". Lives through
its own lifecycle and turns into a seating (and a table assignment) when the
guests arrive.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `guestName` / `guestPhone` | Who booked and how to confirm |
| `partySize` (int > 0) | How many seats are needed — drives the capacity check at seat time |
| `scheduledFor` (timestamptz) | When they say they'll arrive |
| `status` enum `pending \| confirmed \| seated \| cancelled \| no_show` | Lifecycle: book (`pending`) -> `confirmed` -> `seated` (terminal success); `cancelled` and `no_show` are the failure terminals |
| `tableId` (nullable FK) | **Assigned later** — book without a table, assign at seat time (or pre-assign for VIPs) |
| `notes` | "Birthday, bringing a cake", "allergic to nuts" |
| `createdBy` | Which staff member took the booking |
| timestamps | trackChanges |

**Seating a reservation** validates table capacity >= party size — a warnable
violation (staff can override with a reason, e.g. adding a chair), not a hard
refusal.

**Example:** `{ guestName: "Maria", guestPhone: "+1-555-0142", partySize: 6, scheduledFor: "2026-12-11T19:00:00-05:00", status: "confirmed", notes: "Birthday" }`

---

## How it all snaps together

A Friday-night turn of table T12:

```
18:55  reservation for 4 confirmed (no table yet)
19:02  seat: assign T12            free    -> seated     (walk-in route or reservation seat)
19:11  order placed (Phase 4)      seated  -> ordered     (event: order.placed)
20:34  guests ask for the check    ordered -> bill_requested
20:41  payment settled (Phase 6)   bill_requested -> dirty (event: payment.check.settled)
20:46  bussed and cleaned          dirty   -> free
       turn time = 19:02 -> 20:46 = 1h44m  (from table_state_history)
```

Every arrow writes a history row; the grid read (`GET /workspace/floor`)
serves sections -> tables with current state, hiding merged children and (once
Phase 4 lands) pointing at the open order id.

Design decisions worth remembering:

1. **The floor reacts, it doesn't ask.** Table states change through
   *events* from orders/payments — the floor module never queries the order
   engine, so the coupling is one-directional through the Phase 0 bus.
2. **History is a ledger, not a log column.** No mutable "last_changed_at" —
   the append-only history table is the single source for both current-state
   debugging and Phase 8 turn-time reports.
3. **Walk-outs are visible by design.** The `seated -> free` edge stays legal
   (with reason + permission) because forbidding it would just push theft
   into worse places; instead it's auditable.
4. **Reservations defer the table.** `tableId` is nullable until seating so
   the book-at-10am flow never has to predict Friday's table availability.
