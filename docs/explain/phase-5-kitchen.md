# Phase 5 — Kitchen: orders become tickets on the line

A guided tour of the planned Phase 5 data model, written for a programmer who
does not know restaurant management. Each table gets: what it is for, what
every field is for, and an example.

> **Status: built.** This explains the *design* captured in
> `docs/plan/05-kitchen.md`; the implementation matches it, with three
> notes recorded in the phase doc's status header (the dedupe key is
> `(workspace_id, source_event_id, station_id)` over the event `seq`, the
> ticket bump is a two-stage ready → served flow, and reprint/sequencing
> are deferred).

**The restaurant problem it solves:** the kitchen does not read orders — a
cook facing 30 simultaneous orders doesn't want "table 12's order"; they want
*their* queue: the grill items, oldest first, with how long each has been
waiting. This phase turns fired order events (Phase 4) into **kitchen
tickets** routed to prep **stations** (Phase 1's `kitchen_stations`), and
gives a KDS client the flow a line cook lives by: see it -> start it -> bump
it when ready, plus undo (recall) and re-route. It is a *projection +
reaction* domain: kitchen owns no pricing and never mutates orders — it
consumes order events and emits its own for the floor and reporting.

Restaurant vocabulary you'll need: **KDS** (kitchen display system — the
screens replacing printed tickets above the line), **the line** (the cooking
stations row), **station** (grill / fryer / salad / bar — where an item is
prepared; each menu item carries a `station_id` from Phase 1), **bump** (tap
an item when it's done — it leaves the screen), **recall** (un-bump — the
"wait, that burger was for the *other* table" undo), **expo** (the
expediter — the person who routes food out and catches items no station
owns), **ticket** (one batch of items for one course, like a printed chit).

## The one design idea: event-driven projection with a dedupe key

Phase 4 emits `order.course.fired`. A subscriber in `src/events/subscribers/`
listens and creates tickets. The reliability trick is in the schema: every
ticket stores the **`source_event_id`** of the event that created it, with a
unique `(workspace_id, source_event_id)` constraint — so if the event is
ever replayed or delivered twice (the bus is at-least-once in spirit), the
insert collides and nothing duplicates. Event replays are safe *by
construction*, not by careful code.

---

## 1. `kitchen_tickets` — one batch for one station

**What it is:** The kitchen-facing projection of one fired course for one
station: "Table 12 — grill: 2 burgers". Created by the event subscriber,
grouped by station, one per (course, station) pair touched.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `orderId` (FK) | Which order this ticket came from — printed on the chit, joins for reporting |
| `courseId` (nullable FK) | Which course fired — nullable (single-course orders) |
| `tableId` (nullable) | Denormalized "T12" for the screen — cooks think in tables, not order ids |
| `state` enum `queued \| preparing \| ready \| served \| recalled` | The ticket lifecycle — see flow below |
| `sourceEventId` | **The dedupe key**: the `order.course.fired` event's id. Unique per workspace — replays insert-collide instead of duplicating |
| `createdAt` | When it appeared (queue age math starts here) |

**Example:** `{ orderId: <#238>, courseId: <Mains>, tableId: <T12>, state: "preparing", sourceEventId: <evt 493> }`

**Ticket state is derived from its items** (below): all items ready -> ticket
`ready`; `served` is the expo's terminal bump ("out the door");
`recalled` reopens a recently-served ticket within a configurable window
(scope 49) and writes a transition row.

## 2. `kitchen_ticket_items` — the per-station work units

**What it is:** The individual items on a ticket, each routable and bumpable
on its own — the real burger count the grill cook works through.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `ticketId` (FK, cascade) | Parent ticket |
| `lineItemId` (FK) | The Phase 4 order line — the link back for void propagation and reporting |
| `stationId` (FK) | Where this item cooks. **Routing rule:** the menu item's `station_id` (Phase 1); null station -> the default station (first by position) or the auto-created per-workspace **"expo" catch-all** station on first use |
| `state` enum `queued \| preparing \| ready \| voided` | Per-item flow: `queued` -> `preparing` (stamp `startedAt`) -> `ready` (stamp `bumpedAt`); `voided` mirrors Phase 4 line voids |
| `startedAt` / `bumpedAt` (timestamptz, nullable) | **The prep timers.** Elapsed = now − startedAt while preparing; bump time feeds speed reports |
| timestamps | trackChanges |

**Example:** `{ ticketId: <T12-grill>, lineItemId: <line 5>, stationId: <Grill>, state: "ready", startedAt: 19:31, bumpedAt: 19:37 }` — burger off the grill in 6 minutes.

## 3. `ticket_item_transitions` — the timing ledger

**What it is:** Append-only, one row per item state change — the kitchen's
`table_state_history`. Current state answers the cook; this table answers the
owner: "how long do grill items take at Friday peak?" (scope 52).

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `ticketItemId` (FK) | Which item |
| `fromState` / `toState` | The transition |
| `actorUserId` | Who bumped/recalled — accountability when two cooks share a screen |
| `createdAt` | When — the timestamp pair (`queued -> preparing`, `preparing -> ready`) is the ticket-time report |

**Example:** `{ ticketItemId: <item>, fromState: "preparing", toState: "ready", actorUserId: <Chef Ryo> }`

---

## Behavior (the schema's contract)

- **Ticket generation** (scope 45–46): `order.course.fired` -> group the
  course's line items by station -> one ticket per station. `order.item.voided`
  -> flip the matching ticket item to `voided` (or drop it if never started)
  — the kitchen never cooks a cancelled burger.
- **Expediting** (scope 50): the queue read (`GET /workspace/kitchen/tickets?stationId=&state=`)
  serves tickets oldest-first with per-item elapsed times so the expo sees
  what's about to go late.
- **Re-route** (scope 51): `POST .../items/{itemId}/reroute { stationId }`
  moves an item between stations (grill slammed -> move the veggie burger to
  saute) — a transition row records it. Station management itself stays in
  Phase 1's routes, extended in place.
- **Recall window**: reopening a served ticket is only legal within N
  minutes — beyond that, "served" is history.

---

## How it all snaps together

Course 1 fires at table 12 (2 burgers, 1 caesar, 2 colas):

```
order.course.fired (event 493)
  -> subscriber groups items by station:
       Grill ticket:  2x Classic Burger     (items route via menu_item.station_id)
       Prep ticket:   1x Caesar Salad
       Bar ticket:    2x Cola
  -> each ticket: state queued, sourceEventId 493   (replay of 493 -> unique hit -> no-op)

Grill screen:  start ticket -> preparing; item 1 bump 19:35; item 2 bump 19:37
               (transition rows land for every change)
  -> all items ready -> ticket ready
Expo:         bump ticket -> served
Wait:         wrong table! recall within window -> recalled, reopened, re-served
Meanwhile:    order.item.voided on the salad (guest cancelled pre-prep)
               -> salad ticket item flips voided, never cooked
```

The **first end-to-end service demo** this phase unlocks (M6):
seat (Phase 3) -> order (4) -> fire (4) -> bump (5) -> ready.

Design decisions worth remembering:

1. **Kitchen never mutates orders.** The arrow is strictly
   orders -> events -> kitchen projection; the only writes back are kitchen's
   own states. Coupling is one-directional through the Phase 0 bus.
2. **Dedupe by construction.** `sourceEventId` + unique constraint makes
   ticket creation idempotent against event replays — reliability lives in
   the schema, not in a careful subscriber.
3. **Timing is a first-class ledger.** `startedAt`/`bumpedAt` plus
   append-only transitions mean the prep-speed report (Phase 8) is a
   subtraction over recorded history, not instrumentation bolted on later.
4. **A projection is allowed its own tables.** Tickets aren't derivable from
   orders alone (stations, bumps, recalls are kitchen-local truth) — hence
   three tables instead of a fancy query.
