# Restaurant Management Engine — Agent Guide

`restaurant-management-engine` is a Bun-native, multi-tenant HTTP API for restaurant operations
(catalog, floor, orders, kitchen, inventory, staff, payments, reporting). It is mid-build:
auth, organization, user, workspace, member, and invitation routes; the full tenancy schema
(organizations, workspaces, members, invitations, activity logs); services for those aggregates;
a permissions scaffold; and Phases 1-5 of the operational domains — the catalog (M2), recipes &
inventory (M3, now consuming order-driven depletion), the floor (M4), the orders engine
(M5), and the kitchen (M6) — are complete. The remaining operational domain modules (payments,
staff, reporting) are not built yet — their delivery plan is `docs/plan.md` with one doc per phase
under `docs/plan/`.

Design/scope lives in the docs — load them only when the task needs them:

- `docs/architecture.md` — layers, request lifecycle, source layout, dependencies, config.
- `docs/data-model.md` — identity/tenancy model, tables, invariants, known gaps.
- `docs/api.md` — API conventions and the wired endpoint catalog.
- `docs/product-scope.md` — full feature list and domain rules.
- `docs/testing.md` — how tests are written and run in this codebase.
- `docs/plan.md` + `docs/plan/` — delivery plan for the operational domains: phase order and,
  per phase, the data model, API surface, permissions, events, and testing plan. Load the
  relevant phase doc when building a domain.

## Commands

```bash
bun install            # install from bun.lock
bun run dev            # NODE_ENV=development bun run --watch --check ./src/index.ts
bun run typecheck      # bunx tsc --noEmit
bun run test           # test:setup (create/migrate/truncate test db) + bun test with envPreload
bun run db:generate    # diff schema -> drizzle/<timestamp>_<name>/
bun run db:migrate     # apply pending migrations
bun run auth:generate  # regenerate auth-schema.ts from the Better Auth config
```

- Verify with `bun run typecheck` before finishing any change.
- ALWAYS write tests for new or changed code that warrants them (routes, services, utils,
  schema behavior) — not as an afterthought. Run `bun run test` to verify they pass.
- After schema edits: `db:generate`, review the generated SQL, then `db:migrate`.
- Tests: `bun:test` only, colocated in `__tests__/` next to the code under test. Run tests
  via `bun run test` (never bare `bun test <file>` — it skips the preload and hits the dev
  database). Full rules: `docs/testing.md`.
- Never hand-edit generated artifacts: `drizzle/**`, `auth-schema.ts`.

## Layout

```
src/index.ts                  entrypoint: PORT check, requestId/cors/secureHeaders, apiV1, static, Bun.serve, shutdown
src/auth.ts                   betterAuth (Drizzle adapter, email/password, username + openAPI plugins)
src/db/connect.ts             Bun.SQL client + drizzle; exports db, DBExecutor, testConnection, closeConnection
src/db/schemas/*.ts           one file per table: table + Zod schemas + types (incl. domainEvents,
                              webhookSubscriptions, webhookDeliveries)
src/db/utils/trackChanges.ts  created_at / updated_at columns
src/events/                   the domain events machinery: eventTypes (typed registry),
                              eventEnvelope (channel envelope), bus (post-commit, fire-and-forget),
                              sseRegistry (live fan-out), webhookEnqueue + channels (bus
                              consumers, registered at startup, never as import side effects),
                              webhookDeliveryWorker (table-driven poll + trigger, ~5s),
                              subscribers/ (domain consumers: kitchen.ts turns fired courses
                              into routed tickets and propagates line voids)
src/middlewares/              authMiddleware (session -> context, 401 NOT_SIGNED_IN),
                              organizationMemberMiddleware (x-organization-id -> membership row),
                              workspaceRoleMiddleware (x-workspace-id -> workspace role; owners
                              get implicit admin), requireLevelPermissions (declarative
                              permission middleware) — the org member middleware is consumed
                              by the invitation and direct-user routes; the workspace role
                              middleware by every workspace-scoped mount (catalog, inventory,
                              floor, orders, kitchen, activity, events, webhooks)
src/services/                 DB-access classes (organizations, organization members,
                              organization invitations, workspaces, workspace members, users,
                              ActivityLogger, EventLogger, DomainEventsService (SSE backlog),
                              WebhooksService (subscriptions + delivery queue), the catalog
                              aggregates (categories, tax classes, kitchen stations, menu
                              items, item variants, modifier groups, item modifier groups,
                              availability windows, PosMenuService), and the inventory
                              aggregates (ingredients incl. par levels, unit conversions,
                              inventory movements — the stock ledger writer, suppliers,
                              purchase orders, recipes, modifier ingredient links, stock
                              counts), and the floor aggregates (sections, tables —
                              the state machine, layout, merge/split, grid read —,
                              reservations), the kitchen aggregates (kitchen tickets —
                              the event-driven projection and KDS state machines —,
                              kitchen stations incl. default-station resolution);
                              AccountsService orchestrates
                              organization + default workspace)
src/services/catalog/         pure resolution helpers (resolveItemPrice,
                              resolveItemAvailability)
src/services/inventory/       unit-math helpers (resolveConversionFactor,
                              convertQuantityToBase — exact-direction conversion rows only)
src/utils/                    AuthContext helpers, tenant header helpers (organizationContext,
                              workspaceContext — incl. requireWorkspaceContext and the
                              verifyOrganizationIdParam path-param guard), error classes
                              (InternalError, NotFoundError, ForbiddenError, ConflictError),
                              AssetStorage (save/remove files under static/),
                              webhookSecrets (AES-256-GCM secret encryption + HMAC signing)
src/utils/roles-permissions/  per-role permission strings + checkLevelPermissions +
                              domainPermissions (pre-declared operational-domain vocabulary)
src/utils/activityLoggerHelpers.ts  defineActivity / buildChanges / renderSummary audit helpers
src/utils/activityDefinitions.ts    per-entity audit definitions (organizationActivity, workspaceActivity, ...)
src/v1/api/index.ts           /api/v1 router: health, /doc, /doc/ui, auth routes, public
                              order status, auth guard, organizations/users/workspaces/
                              invitations routes, tenant middlewares, workspace-scoped
                              catalog + inventory + floor + orders + feed mounts, 404/onError
src/v1/api/__tests__/scenarios/ persona journey tests walking the whole api end to end
                              (onboarding, staffing, menu, inventory, floor, orders, events &
                              webhooks) — extend these with each new phase's routes
                              (docs/testing.md §8)
src/v1/api/routes/*.ts        route modules per domain (auth, organizations, users, workspaces,
                              invitations, catalog — categories, tax classes, kitchen
                              stations, menu items, item variants, modifier groups, item
                              modifier groups, availability, POS menu — inventory:
                              ingredients, unit conversions, stock/waste/adjustments,
                              suppliers, purchase orders, recipes, modifier links, counts,
                              par levels — floor: sections, tables (state machine, merge/
                              split, layout, grid), reservations — orders (lifecycle,
                              line items, courses, checks, discounts, public status) —
                              kitchen (KDS ticket queue, start/bump/recall/reroute) —
                              activity, events (SSE), webhooks wired)
static/                       served at /static/* (serveStatic); uploaded assets, not committed
src/v1/utils/apiErrorResponse.ts  errorResponseSchema + createErrorResponse
auth-schema.ts                Better Auth tables + user Zod schemas (generated)
```

## Code conventions

- Bun runtime, no bundler/ts-node. Relative imports without file extensions.
- Style: double quotes, semicolons, 2-space indent, trailing commas. Named functions,
  `export { ... }` and `export type { ... }` at the bottom of the file.
- TypeScript is strict with `noUncheckedIndexedAccess`. Avoid `any` and non-null assertions
  when a guard is reasonable.
- Always import `{ z }` from `@hono/zod-openapi`, never from `zod`, so schemas work in
  OpenAPI and support `.openapi({ example })`.
- Use `StatusCodes` from `http-status-codes` instead of numeric literals.

## Database conventions

- Tables: `snakeCase.table("plural_name", { camelCaseKey: uuid("snake_column") })` — camelCase
  in TypeScript, snake_case in SQL.
- Each schema file exports the table plus `selectXSchema`, `insertXSchema` (omit server-managed
  fields), `updateXSchema` (`pick` mutable fields), and `X` / `InsertX` types.
- Build Zod with `createSchemaFactory({ zodInstance: z })`; enum values as `as const` + `pgEnum`.
- Domain PKs are `uuid().defaultRandom()`; FKs to Better Auth users are `text` -> `user.id`.
- Use `...trackChanges` for `created_at`/`updated_at`, `timestamptz` elsewhere.
- Declare `onDelete` on every FK. Tenant integrity uses composite FKs on `(id, organization_id)`.
- Slugs are server-generated (`slugify` + `nanoid`); clients never send them.
- Domain schemas have no `relations()`; use explicit joins, not `db.query.*`.
- Money is integer minor units. Payments are an immutable ledger. Never store card data.

## API conventions

- Define the contract first: `createRoute({ method, path, tags, request, responses })`, then
  register with `router.openapi(route, handler)`.
- Document every status code, including errors, using `errorResponseSchema`.
- Read validated input via `c.req.valid("json" | "param" | "query" | "form")` (form for file
  uploads, e.g. the logo route).
- File uploads: multipart bodies with a `z.file().mime([...]).max(bytes)` field that needs an
  explicit `.openapi({ type: "string", format: "binary" })` for document generation; save via an
  `AssetStorage` instance configured per location (`subPath`, allowed MIME types, max size).
  `save` returns `{ ok: false, error }` for expected failures — map it to a 400 with
  `createErrorResponse`, and never let a failed removal of a replaced file fail the request.
- Errors: throw `NotFoundError` / `InternalError`, or return `createErrorResponse(...)` with a
  status. Unexpected errors are logged by the global `onError`.
- Auth: `getContextUser(c)` / `getContextSession(c)`, typed as `{ Variables: AuthContext }`.
  Take user ids from the session, never from the request body.
- Router order in `src/v1/api/index.ts` matters: public routes -> `/doc` -> auth routes ->
  `use(authMiddleware)` -> protected routes -> `notFound`/`onError` last.
- Sessions carry no tenant. Resolve organization/workspace from the request and authorize
  against `organization_members` / `workspace_members`; operational data hangs off `workspace_id`.

## Service conventions

- One class per aggregate, constructor `private readonly db: DBExecutor` so it works inside
  `db.transaction(...)`.
- Cross-aggregate flows (e.g. account setup) get an orchestration service that composes the
  aggregate services with the same db/transaction executor (`AccountsService` pattern).
- Export prop/response types and their schemas. Return DTO objects (`{ organizations }`) and
  `null` for missing rows instead of throwing. Lookup services used for authorization may
  return extra context (e.g. `getOrganizationById` also returns the caller's membership row) —
  prefer reusing that over a second query.
- Authorization, slug generation, and server-managed fields are decided in the route/service
  layer, not in Zod schemas.

## Domain rules that shape the code

- Tenancy: `user` -> `organization_members` -> `workspace_members`, with workspace
  membership requiring organization membership. Organization `owner` implicitly
  holds the workspace `admin` role on every workspace of its organization
  (owners are allowed to not be workspace members); organization `admin` may
  create workspaces (`workspace:create`) but has no implicit workspace access —
  workspace access comes from `workspace_members` rows.
- Account setup has two entry points, both via `AccountsService`: `POST /api/v1/auth/account`
  (public — signs the user up, then creates organization + default workspace + session cookies)
  and `POST /api/v1/organizations/account` (signed-in user). Both create the organization with
  the caller as `owner` and a default workspace (name defaults to the organization name) with
  the caller as workspace `admin`.
- Invitations: one pending row per `(organization_id, invited_user_email)` enforced by a partial
  unique index; terminal statuses are kept as history. No scheduler — expire lazily on read.
- Permissions: namespaced strings (`resource:action` / `resource:sub:action`) declared per role in
  `src/utils/roles-permissions/`. Two levels (organization, workspace) plus `organizationWorkspace`
  (either level grants). Check with `checkLevelPermissions(...)`, passing roles resolved from
  membership rows — never client input. Every operational domain's vocabulary is pre-declared in
  `domainPermissions.ts`; the full catalog is granted to workspace `admin` today, with `member`
  grants tuned per phase. Only `owner` (org) and `admin` (workspace) roles carry
  grants so far, plus organization `admin` which grants `organization:user:create`
  (`organizationPermissions` also keys `member` with an empty list to match
  the `organization_roles` enum).
- Audit: every state change should write an append-only `activity_logs` row via `ActivityLogger`
  (constructed with the same transaction as the mutation), calling `recordChange(...)` with the
  entity's definition from `src/utils/activityDefinitions.ts` (e.g. `organizationActivity`),
  whose `diff` allowlist is declared with `defineActivity(...)`. Reports and tickets remain
  derived projections of domain events.
- Events: operational state changes also write an append-only `domain_events` row via
  `EventLogger` on the same transaction (payload is notification-only: the entity id keyed
  per entity), with types declared in the typed registry `src/events/eventTypes.ts` mirroring
  the audit vocabulary (`domain.entity.action`), and dispatch the committed row on the
  post-commit bus (`src/events/bus.ts`) — never before commit. Channel consumers (SSE
  fan-out, webhook enqueue -> delivery worker, the inventory depletion subscriber
  consuming `order.course.fired` / `order.placed`, and the kitchen subscriber
  consuming `order.course.fired` / `order.item.voided`) are registered at startup via
  `src/events/channels.ts`; they are fire-and-forget and must never fail a mutation. The
  catalog mutations (categories, tax classes, kitchen stations, menu items incl. the 86
  `sold_out`/`restocked` transitions, item variants, modifier groups + modifiers incl.
  the composition verbs attached/detached/nested/unnested, and availability windows) and
  the inventory mutations (ingredients, recipes incl. version bumps, suppliers, purchase
  orders incl. lifecycle transitions, modifier depletion links, stock counts; every
  `stock_movements` insert emits `inventory.movement.recorded`), and the floor mutations
  (sections, tables incl. every state transition — `seated` and `state_changed` — and
  merge/split, reservations incl. the status transitions; the reservation seat drives
  both `floor.table.seated` and `floor.reservation.seated`), and the orders mutations
  (lifecycle incl. `order.placed`/`order.completed`, line items incl. void/comp, course
  fires — `order.course.fired` drives the depletion subscriber — discounts, and check
  ops) are the current producers. Unit conversions, par levels, and webhook subscription changes are audited but emit no
  events (config, not operational state).
- Inventory: the `stock_movements` ledger is append-only and the single source of truth —
  on-hand stock is a projection (SQL sum of signed quantities), never a stored column;
  `InventoryMovementsService.recordMovement` is its only writer and the seam Phase 4's
  order-depletion subscriber calls (transaction-scoped, composes inside a caller's
  transaction; the event returns un-dispatched for the caller to dispatch post-commit).
  Movement quantities are normalized to the ingredient's base unit at write time through
  `unit_conversions` (exact-direction rows only; a missing pair is a 409, never a silent
  assumption). Ingredient deletion archives when anything references the row (movements,
  or a recipe/purchase/count line via the restrict FKs caught as SQLSTATE 23503/23001);
  changing an ingredient's base unit is refused while movements exist. Recipes are
  versioned: create/PATCH insert the next version row and flip `is_current`; lines snapshot
  the ingredient cost. PO receives are additive (delta per line); waste/manual adjustments
  carry mandatory reasons and stay admin-only.
- Webhooks: subscriptions are workspace-scoped under `webhook:manage` (admin-granted);
  secrets are AES-256-GCM encrypted at rest (`WEBHOOK_ENCRYPTION_KEY`, see
  `src/utils/webhookSecrets.ts`) and returned exactly once on create. Delivery is
  table-driven (`webhook_deliveries`, unique on `(subscription_id, event_seq)`), signed
  with `X-RM-Signature: t=<unix>,v1=<hmac-sha256>` over `timestamp.body`, retried on the
  ~1m/5m/30m/2h ladder, dead-lettered after 5 attempts, and manually redeliverable.
  Retention, replay tooling, and secret rotation stay in Phase 9.

## Known issues (fix only when touching that module)

- Permissions enforcement is just starting: `checkLevelPermissions` is called in the organizations
  routes (`organization:update` on `PATCH /{id}` and `PUT /{id}/logo`, resolved from the caller's
  `organization_members` row) and in the workspaces routes (`workspace:update` on `PATCH /{id}` and
  `workspace:member:update`/`workspace:member:remove` on `PATCH|DELETE /{id}/members/{memberId}`,
  checked at `organizationWorkspace` level from both membership rows, with the organization owner's
  implicit workspace admin applied by `effectiveWorkspaceRole`). The organization-scoped
  invitation routes enforce permissions declaratively via `requireLevelPermissions` route
  middleware (`organization:invitation:read`, `organization:member:invite`), as do the workspace-
  scoped catalog (`catalog:read`, `catalog:category:*`, `catalog:tax:*`,
  `catalog:station:*`, `catalog:item:*` — the sold-out toggle and image upload check
  `catalog:item:update` — `catalog:modifier:*` for groups, modifiers, attachments,
  and nesting, and `catalog:availability:*` for windows; the composite menu read checks
  `catalog:read`) and inventory (`inventory:read`, `inventory:ingredient:*`,
  `inventory:recipe:*`, `inventory:supplier:*`, `inventory:purchase:*`,
  `inventory:count:*` — waste checks `inventory:waste:record`, manual adjustments
  `inventory:adjust:create`; conversions and par levels check
   `inventory:ingredient:update`, modifier links `inventory:recipe:update`), floor
   (`floor:read` for the grid and all reads, `floor:section:*`, `floor:table:*` —
   state transitions, seating, and layout check `floor:table:update`, merge/split
   check `floor:table:merge`/`floor:table:split`, `floor:reservation:*` — the
   reservation seat checks `floor:reservation:update`), orders (`order:read`,
   `order:create`, `order:edit` on place/items/courses/customer/notes,
   `order:item:add`, `order:item:void`, `order:item:comp` (also granted at
   organization level), `order:discount:apply`, `order:cancel`,
   `order:check:create`/`order:check:update` on split/merge/transfer), kitchen
   (`kitchen:read`, `kitchen:ticket:bump` on start/bump incl. item-level,
   `kitchen:ticket:recall`, `kitchen:ticket:reroute`; members hold the KDS
   surface — read, bump, recall), activity
   (`activity:read`, every role), events (`event:read`, every role), and webhooks
   (`webhook:manage`, admin only) routes. The organization-scoped direct user creation route
   enforces `organization:user:create` the same way. No other route or
   service enforces permissions yet.
- Tenant context: `organizationMemberMiddleware` (resolves `x-organization-id`, sets
  `userOrganizationMember`) and `workspaceRoleMiddleware` (resolves `x-workspace-id`, sets
  `userWorkspaceMemberRole`; owners get an implicit `admin`) are wired in `src/v1/api/index.ts`
  after the currently mounted domains — only route mounts registered after those `use(...)` lines
  are guarded. The organization-scoped invitation routes are the first consumers, mounted between
  the two `use(...)` lines (tenant header but no workspace role); they address the organization
  only through the header, with no path param, so the header cannot disagree with the URL.
  When a route does carry an organization path param, the handler must verify it matches the
  header organization. `getContextWorkspaceRole` returns `undefined` when
  `workspaceRoleMiddleware` has not run; workspace-scoped handlers read the
  tenant via `requireWorkspaceContext` (which throws `ForbiddenError` in that
  case) and guard organization path params with `verifyOrganizationIdParam`.
  The order of the two middlewares
  matters: `workspaceRoleMiddleware` reads the membership row `organizationMemberMiddleware`
  sets.
- All currently planned route modules are wired (auth, organizations incl. member listing,
  role updates, and removal, users, workspaces, invitations, catalog — categories, tax
  classes, kitchen stations, menu items incl. image upload and the 86 sold-out toggle,
  item variants, modifier groups with modifiers/nesting and item attachments, availability
  windows, and the composite `GET /workspace/catalog/menu` POS read — inventory —
  ingredients, unit conversions, stock/waste/adjustments, suppliers, purchase orders with
  the send/receive/close/cancel lifecycle, versioned recipes, modifier depletion links,
  stock counts, par levels — floor — sections, tables with the state machine/merge/split/
  layout/grid, reservations — orders (Phase 4: the order lifecycle, line items with
  frozen catalog snapshots, courses, checks, discounts, the pure totals engine in
  `src/services/orders/`, idempotency keys, and the public guest status read) —
  kitchen — Phase 5: the KDS ticket queue with elapsed times, ticket/item
  start/bump, window-checked recall, and reroute; tickets are never created
  by a route, the subscriber projects fired courses and voids) —
  activity feed, SSE events stream, webhooks). Phases 1-5 (catalog, recipes &
  inventory, floor, orders, kitchen) are complete; the remaining operational
  domain modules (payments, staff, reporting) are not built yet — see
  `docs/plan.md`. `ActivityLogger` is called from the organizations, workspaces, members,
  invitations, catalog, tax class, kitchen station, menu item, item variant, modifier
  group, item modifier group, availability window, ingredients (incl. par levels),
  unit conversions, suppliers, purchase orders, recipes, modifier ingredient links, stock
  counts, webhooks, floor (sections, tables, reservations), orders (lifecycle,
  line items, checks, discounts), and kitchen tickets services; `EventLogger`
  from the catalog, inventory, floor, orders, and kitchen services (the
  current producers). Pure resolution helpers live in
  `src/services/catalog/` (`resolveItemPrice`, `resolveItemAvailability`), the
  unit-math helpers in `src/services/inventory/`
  (`resolveConversionFactor`, `convertQuantityToBase`), and the money engine in
  `src/services/orders/computeTotals.ts` (`computeTotals` — the single place order and
  check totals are computed); `PosMenuService` serves the composite menu read.
- Domain tables lack `relations()` by convention (see `docs/data-model.md` § Known gaps); the
  former missing-index debt is paid down (org members by user, invitations by email+status and
  inviter, workspaces by organization, workspace members by workspace and organization).
- "At least one organization owner" is enforced in the service
  (`OrganizationMembersService.updateOrganizationRole` / `removeOrganizationMember` raise
  `ConflictError` on the mutation's transaction when the target is the only owner); the
  owner-only member routes additionally refuse self role-change/self-removal, and
  `PATCH /workspaces/{id}` now also edits the workspace money-time settings
  (`currency` ISO-4217 / `timezone` IANA / `businessDayBoundary` `HH:MM`, all validated,
  diffed into the `workspace.updated` audit row).
- Invitation acceptance is implemented in `OrganizationInvitationsService.acceptInvite`
  (case-insensitive email matching, "not already a member" check, membership insert via
  `OrganizationMembersService.addOrganizationMember`, `invitation.accepted` + `member.created`
  audit rows, all in one transaction) and exposed at
  `POST /organizations/{organizationId}/invitations/{invitationId}/accept` — mounted with the
  session-scoped invitation routes before the tenant middlewares (the invitee is usually not a
  member yet; no tenant header, the email match authorizes). The `email_verified` flag is not
  enforced; the accepter is matched by account email.
- Direct user creation is implemented in `OrganizationUsersService.createOrganizationUser`
  (user + credential `account` rows inserted directly with Better Auth's default
  `hashPassword` — not via `auth.api`, so the whole flow shares one transaction — plus the
  organization membership as plain `member` and, when a `workspaceId` of the organization is
  supplied, a workspace membership as plain `member`; `member.created` audit row, with the
  workspace addition writing its own `workspace_member.created` row) and exposed at
  `POST /organization/users` — mounted with the organization-scoped routes between the tenant
  middlewares, guarded by `organization:user:create` via `requireLevelPermissions` (granted to
  organization `owner` and `admin`). The caller provides the initial password; duplicate
  email/username is a conflict, a foreign/unknown workspace is a 404.

## Environment and runtime

- `.env` is gitignored and auto-loaded by Bun. Required keys: `PORT`, `DATABASE_URL`,
  `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `WEBHOOK_ENCRYPTION_KEY` (base64, 32 bytes —
  encrypts webhook signing secrets; the test preload pins its own key).
- Postgres via `DATABASE_URL`; drizzle-kit targets the `public` schema.
- Smoke check after `bun run dev`: `GET /api/v1/health`, OpenAPI at `/api/v1/doc`, UI at
  `/api/v1/doc/ui`.
- Do not add a new framework, runtime, ORM, or validation library; extend the existing stack.

## Task routing

- New table/column -> `src/db/schemas/<name>.ts`, then `bun run db:generate` + `db:migrate`.
- New endpoint -> `src/v1/api/routes/<domain>.ts` (contract + handler) + `src/services/<domain>Service.ts`,
  then mount it in `src/v1/api/index.ts` before `use(authMiddleware)` if it is public.
- New file upload location -> an `AssetStorage` instance in the route module (or service) with
  the appropriate `subPath`, MIME allowlist, and max size; assets must be removed when replaced.
- New error type -> a class in `src/utils/` with `code`, `name`, and `handle(c)`, registered in
  the `onError` chain.
- Tenancy/auth behavior -> check `docs/data-model.md` before changing anything.

## Working agreements

- Follow the patterns above instead of introducing alternatives; keep diffs focused.
- Update the relevant `docs/*.md` when schema, API shape, or tenancy behavior changes.
- Do not commit unless asked.
- Commit/push workflow (follow this sequence exactly):
  1. When the user says "now commit the changes", draft a good commit message
     (concise, imperative mood, matching the repo's commit style) and present it
     to the user. Do NOT commit yet.
  2. Commit only after the user confirms the message (or approves an adjusted
     version). If the user dictates their own message, use it verbatim.
  3. Push only when the user explicitly says to push. Never push unprompted.

### Commit messages (Conventional Commits for release-please)

`.github/workflows/release-please.yml` parses every push to `main` to decide the version
bump and generate `CHANGELOG.md`, so commit messages MUST follow Conventional Commits:

- Format: `<type>(<scope>)?: <subject>` — subject lowercase, imperative, no trailing
  period. Example: `feat(auth): add user session list and revoke routes`.
- Release-affecting types: `feat:` → minor bump, `fix:` → patch bump (`perf:`/`revert:`
  also get changelog sections). Anything else (`chore:`, `docs:`, `test:`, `style:`,
  `ci:`, `refactor:`) does not cut a release on its own.
- Breaking changes: use `feat!:` / `fix!:` or a `BREAKING CHANGE:` footer → major bump.
- Scope: the touched domain or module (`auth`, `catalog`, `workspaces`, `invitations`,
  …) — optional but preferred.
- A body with `-` bullets describing the notable changes is welcome; release-please
  includes it in the changelog entry.
- When drafting messages for the user, use this format by default.
