# Product Scope

`restaurant-management-engine` is the authoritative backend for a restaurant's operational state. It owns
the domain rules for catalog, floor, orders, kitchen, inventory, staff, and money, and exposes them
through a consistent, validated API consumed by any number of clients (POS, kitchen display,
customer ordering, admin, back office). It enforces state transitions, money integrity,
concurrency, idempotency, tenancy, and permissions in one place, so every surface shares a single
source of truth. Reports, tickets, and stock levels are derived projections of the event stream,
not separately maintained data.

## Implementation status

The build order for implementing the domains below lives in [docs/plan.md](plan.md) (master
plan) with one detailed document per phase under `docs/plan/`.

The tenancy foundation is built; the operational domains below are scoped as shown.

| Domain | Status | Notes |
| --- | --- | --- |
| Identity & auth | **Built** | Better Auth (email/password + username), session cookies, profile management |
| Tenancy (organizations, workspaces, members) | **Built** | Services + routes for organizations, users, workspaces, and members (list, role update, removal); at-least-one-owner invariant enforced in the service; workspace money-time settings (`currency`/`timezone`/`business_day_boundary`) editable via `PATCH /workspaces/{id}` |
| Invitations | **Built** | Send/list/revoke/accept shipped as routes (see `docs/api.md`) |
| Audit log | **Built (partial writers)** | `activity_logs` + `ActivityLogger`; organization/workspace/member/invitation/catalog/inventory mutations audited |
| Permissions scaffold | **Built (partial enforcement)** | Catalogs + `checkLevelPermissions`/`requireLevelPermissions`; enforced on organization/workspace update routes, workspace member management, invitation routes, direct user creation, and every catalog + inventory route |
| Events & webhooks | **Built (scaffold + channels)** | `domain_events` log + post-commit bus + typed registry; catalog and inventory mutations emit; SSE stream `GET /workspace/events`; workspace-scoped webhook subscriptions with signed delivery, backoff retries, dead-letter, and redelivery (scope 97–98; see `docs/data-model.md` / `docs/api.md`) |
| Catalog | **Built** | Full menu management: categories, tax classes, kitchen stations, items (images, 86 sold-out with auto-expiry), variants with one default per item, modifier groups with selection rules + nesting, item attachments, availability windows with overnight wrap and seasonal scoping, pure price/availability resolution helpers, and the composite `GET /workspace/catalog/menu` POS read (see `docs/data-model.md` / `docs/api.md`) |
| Inventory & Recipes | **Built (depletion wired)** | Ingredients with base units, explicit unit conversions, the append-only stock movement ledger with the on-hand projection and below-par report, waste/manual adjustments, suppliers, purchase orders with additive receives, versioned recipes with cost snapshots, modifier depletion links, and physical stock counts with variance adjustments — the depletion subscriber consumes order fire/placement events into the ledger (see `docs/data-model.md` / `docs/api.md`) |
| Floor | **Built** | Sections, tables with the live state machine (`free → seated → ordered → bill_requested → dirty → free`, plus the `seated → free` walk-out edge) and append-only state history, saved grid layout, walk-in seating, merge/split with grid hiding, and reservations (create/confirm/cancel/no-show/seat with capacity override) — the `ordered` / `bill_requested` edges arrive with Phases 4/6 (see `docs/data-model.md` / `docs/api.md`) |
| Orders | **Built** | The order lifecycle state machine (`draft → open → in_progress → completed`, cancel-while-unfired) with per-workspace order numbers, server-side price resolution and mandatory catalog snapshots, coursing with fire-with-next, checks (create/split/merge/transfer), permission-gated void/comp/discounts with reasons + approver, optimistic concurrency (`version`) and idempotent mutations (`Idempotency-Key`), the public guest status read, and the inventory depletion subscriber wired to Phase 2's ledger (see `docs/data-model.md` / `docs/api.md`) |
| Kitchen | **Built** | Event-driven kitchen tickets: a subscriber turns fired courses into one ticket per routed station (replay-safe by construction via the event-seq dedupe key), line voids propagate onto ticket items, and the KDS flow — queue with elapsed times, start, item bump, ticket bump (ready → served), window-checked recall, and re-route — operates over an append-only `ticket_item_transitions` timing ledger (see `docs/data-model.md` / `docs/api.md`) |
| Staff, Payments, Reporting | **Planned** | See capabilities below |

## Capabilities

### Catalog

1. Create, read, update, and archive menu items.
2. Organize items into categories and menus.
3. Define item variants.
4. Define modifier groups with min/max and required rules.
5. Nest modifier groups.
6. Define modifier price deltas.
7. Resolve final item price deterministically.
8. Apply per-location price overrides.
9. Apply time-based availability windows and day-parts.
10. Mark items temporarily sold out (86).
11. Propagate 86 status across all channels.
12. Support item images and descriptions.
13. Support tax classes per item.
14. Support kitchen station routing per item.
15. Version menu changes with effective dates.

### Floor

Built (Phase 3): sections/tables/capacity, the table state machine with append-only
state history, walk-in seating, reservations (create/confirm/cancel/no-show/seat with
capacity override), merge/split, and the saved grid layout. Transfer tables between
servers (22) and server-to-section assignment (24) land with Phase 7 (staff); transfer
items between tables and checks (23) with Phase 4 (orders); turn-time tracking (25) is a
Phase 8 read over `table_state_history`.

16. Manage tables, sections, and capacity.
17. Model table state: free, seated, ordered, bill requested, dirty, free.
18. Seat walk-ins.
19. Create, modify, and cancel reservations.
20. Merge tables.
21. Split tables.
22. Transfer tables between servers.
23. Transfer items between tables and checks.
24. Assign servers to sections.
25. Track table turn time.

### Orders

Built (Phase 4): draft creation with per-workspace order numbers, placement (dine-in
drives the table's `seated → ordered` edge), line items with server-resolved prices and
frozen snapshots, modifiers, notes, coursing with on-demand fire (and fire-with-next for
courseless items), reason-coded voids/comps with permission gating, discounts
(order/check level, capped, approver-attributed), checks split/merge/transfer, the
lifecycle state machine with refused illegal transitions, optimistic concurrency, the
`Idempotency-Key` replay, and the public status token read. Splitting by seat/amount is
item/line-based today; per-seat roll-ups stay for later phases.

26. Create draft orders.
27. Place orders.
28. Add, modify, and remove line items.
29. Attach modifiers to line items.
30. Attach notes to items and orders.
31. Support coursing.
32. Fire courses on demand.
33. Void items with reason codes and permission checks.
34. Comp items with reason codes and permission checks.
35. Split checks by seat, item, or amount.
36. Merge checks.
37. Apply discounts.
38. Enforce the order lifecycle state machine.
39. Reject illegal state transitions.
40. Version orders for optimistic concurrency.
41. Support idempotent order mutations.
42. Support order types: dine-in, takeaway, delivery.
43. Attach customer info to orders.
44. Generate public order tokens.

### Kitchen

Built (Phase 5): fired courses project into one routed ticket per station with
`(workspace_id, source_event_id, station_id)` as the replay-safe dedupe key;
line voids propagate (never-started items removed, started ones flip to
`voided`); items without a station route to the default station (first by
position, or the auto-created "Expo" catch-all on first use). The KDS flow —
queue/expedite read with per-item elapsed times, start, item start/bump,
ticket bump (ready → served), recall within a 30-minute window, and re-route —
runs over `kitchen_tickets` / `kitchen_ticket_items` with an append-only
`ticket_item_transitions` timing ledger. Reprinting (a print channel) and
course sequencing display stay for later phases.

45. Generate kitchen tickets from order events.
46. Route tickets to stations.
47. Track ticket state: queued, preparing, ready, served.
48. Track prep timers per item.
49. Support item bumping and recall.
50. Support expediting and course sequencing.
51. Reprint and re-route tickets.
52. Record ticket timing for reporting.

### Inventory & Recipes

53. Define ingredients and units of measure.
54. Define recipes as bills of materials.
55. Deplete stock on sale.
56. Deplete stock on modifier selection.
57. Record waste.
58. Record stock counts and adjustments.
59. Set par levels and reorder thresholds.
60. Track supplier records.
61. Track purchase orders and receipts.
62. Compute theoretical vs actual usage.
63. Track yield and conversion factors.

### Staff & Labor

64. Manage staff records.
65. Assign roles and permissions.
66. Clock in and clock out.
67. Manage shifts and schedules.
68. Compute labor cost against sales.
69. Attribute sales to staff.
70. Compute tip pools.
71. Record tip payouts.
72. Enforce role-based access on every mutation.

### Payments & Billing

73. Record payments as an immutable ledger in integer minor units.
74. Support multiple tender types.
75. Support split payments.
76. Support partial payments.
77. Apply tax rules.
78. Apply service charges.
79. Record tips separately from sales.
80. Process refunds.
81. Process voids with audit trail.
82. Reconcile cash drawer at close.
83. Run end-of-day close.
84. Export transactions to external processors.
85. Never store card data.

### Reporting

86. Report sales by item, category, server, and period.
87. Report food cost and COGS.
88. Report labor cost percentage.
89. Report menu engineering matrix.
90. Report waste and variance.
91. Report table turn and ticket times.
92. Derive all reports from the event stream.
93. Support business-day boundaries in location timezone.

### Platform & Technical

94. Multi-tenant model: tenant, location, resource (see `docs/data-model.md` for the tenancy
    design).
95. Validate every request against a schema.
96. Publish an OpenAPI document.
97. Emit domain events for every state change.
98. Expose webhooks for integrations.
99. Support offline client sync with conflict resolution.
100. Maintain an append-only audit log.
101. Version and migrate the database schema.
102. Validate configuration at startup.
103. Integrate with receipt printers.
104. Integrate with payment terminals.
105. Integrate with delivery aggregators.
106. Integrate with accounting systems.
107. Support loyalty and customer accounts.
108. Expose health and readiness endpoints.
109. Enforce rate limits and request logging.

## Cross-cutting rules that shape every domain

- **Tenancy first.** Every operational row carries a `workspace_id` FK; every query is scoped by an
  authorized workspace. Workspace access requires organization membership (`docs/data-model.md`).
- **Permissions on every mutation.** Route handlers resolve roles from membership rows and check
  `checkLevelPermissions(...)` — never from client input.
- **Money is integer minor units.** Payments are an immutable ledger; never store card data.
- **Audit every state change.** Each mutation writes an `activity_logs` row on the same transaction
  via `ActivityLogger`, using the entity's definition from `src/utils/activityDefinitions.ts`.
- **Events over projections.** Reports, kitchen tickets, and stock levels remain derived
  projections of domain events; event emission is not implemented yet.
- **Idempotency and optimistic concurrency** are required for order mutations (version columns,
  idempotency keys) once the orders domain lands.
