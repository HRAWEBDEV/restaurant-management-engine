# Phase 0 — Foundations Hardening

Status: **complete** (shipped 2026-12: mount zones, handler context helpers, the domain permission
catalog, test factories, the events scaffold — `domain_events`, post-commit bus, `EventLogger`, the
SSE channel, and the pulled-forward webhook subscription/delivery layer — plus the DB gap pay-down:
the six missing indexes and the service-enforced at-least-one-owner invariant, and workspace
money-time settings: `currency` / `timezone` / `business_day_boundary` on `workspaces`, validated
and editable via `PATCH /workspaces/{id}`) · Depends on: nothing ·
Milestone: **M1 — hardened platform**

## Goal

Before the first operational domain lands, make the tenant/permission/event machinery the
default path for everything that follows, and pay down the known gaps recorded in
`docs/data-model.md` § Known gaps. Every later phase assumes this phase's mechanics exist.

## Dependencies

None — works on the existing codebase only.

## Work items

### 1. Consume the tenant middlewares on every future mount

- Decide the final mount policy and enforce it in review: **all** workspace-scoped domain
  routes are registered after both
  `use(organizationMemberMiddleware)` and `use(workspaceRoleMiddleware)` in
  `src/v1/api/index.ts`; organization-scoped (no workspace) routes go between the two
  `use(...)` lines; only truly session-scoped routes (invitations inbox, accept) stay before.
- Add a short comment block in `src/v1/api/index.ts` documenting the three zones (public /
  organization-scoped / workspace-scoped) so the next mount lands in the right zone.

### 2. Handler context helpers

- Add to `src/utils/` (next to `organizationContext` / `workspaceContext`):
  - `requireWorkspaceContext(c)` — returns `{ workspaceId, organizationMember, workspaceRole }`
    or throws `ForbiddenError` when `workspaceRoleMiddleware` has not run; handlers use this
    instead of re-reading headers.
  - A guard that, when a route carries an organization id **path param**, verifies it matches
    the header organization (mismatch → `ForbiddenError`) — this closes the disagreement case
    called out in `AGENTS.md` § Known issues.

Declarative permission middleware already exists: `requireLevelPermissions({ level, permission })`
lives in `src/middlewares/requireLevelPermissions.ts` (with tests), resolves roles from the
context membership rows the tenant middlewares set, and supports organization, workspace, and
`organizationWorkspace` levels. Reuse it everywhere — do not rebuild it.

### 3. Permission catalog — pre-declare every domain's strings

Extend `src/utils/roles-permissions/` with the full permission vocabulary the later phases
will consume (grant them only to `admin` roles today; tune `member` grants per phase as
domains land). Names follow the existing `resource:action` / `resource:sub:action` style:

| Domain | Permission strings (readers shown; `:create`/`:update`/`:delete` variants implied per resource) |
| --- | --- |
| catalog | `catalog:read`, `catalog:category:*`, `catalog:item:*`, `catalog:modifier:*`, `catalog:tax:*`, `catalog:availability:*`, `catalog:price:update`, `catalog:station:*` |
| inventory | `inventory:read`, `inventory:ingredient:*`, `inventory:recipe:*`, `inventory:supplier:*`, `inventory:purchase:*`, `inventory:count:*`, `inventory:waste:record`, `inventory:adjust:*` |
| floor | `floor:read`, `floor:section:*`, `floor:table:*`, `floor:reservation:*` |
| orders | `order:read`, `order:create`, `order:edit`, `order:item:add`, `order:item:void`, `order:item:comp`, `order:discount:apply`, `order:check:*`, `order:cancel` |
| kitchen | `kitchen:read`, `kitchen:ticket:bump`, `kitchen:ticket:recall`, `kitchen:ticket:reroute`, `kitchen:station:*` |
| payments | `payment:read`, `payment:capture`, `payment:refund`, `payment:void`, `payment:drawer:*`, `payment:eod:close` |
| staff | `staff:read`, `staff:manage`, `labor:clock`, `labor:schedule:*`, `labor:tips:*` |
| reports | `report:read` |

Declare them now (even with empty grants) so no phase invents ad-hoc strings. Test the checking
*behavior* (`checkLevelPermissions` / `requireLevelPermissions`) with role inputs derived from
the catalogs — never assert the in-progress grant lists themselves (`docs/testing.md` § 2).

### 4. DB gap pay-down (from `docs/data-model.md` § Known gaps)

Done 2026-12-10:

- Added the missing indexes: `organization_members (user_id)`,
  `organization_invitations (invited_user_email, status)`, `organization_invitations (invited_by)`,
  `workspaces (organization_id)`, `workspace_members (workspace_id)`,
  `workspace_members (organization_id)`.
- Implemented the **owner invariant** at the service level: demoting or removing an
  organization's only owner raises `ConflictError` from
  `OrganizationMembersService.updateOrganizationRole` / `removeOrganizationMember`, checked
  inside the mutation's transaction. (A transfer-ownership endpoint stays optional/deferred —
  promoting a second owner is the supported path today.)
- No work left on the schema-export cleanups — the `organizationRoleEnum`/`workspaceRoleEnum`
  renames, the `updateWorkspaceMemberSchema` spelling fix, and the narrowed invitation/member
  insert schemas already landed.

### 5. Domain events scaffold

Decisions (settled 2026-12 against the notify-then-fetch consumer model):

- **Events are notifications, not state dumps.** `payload` carries only the entity id,
  keyed per entity (`categoryId`, `itemId`, `tableId`, …). Clients refetch the entity
  through its normal GET endpoint and read the activity feed for "who changed it and what
  moved". This keeps payloads stable, avoids mirroring API response shapes inside events,
  and lets different clients (POS, KDS, dashboard) apply their own consume policy.
- **Same action vocabulary as audit.** Event types are dotted lowercase
  `domain.entity.action` (`catalog.category.created|updated|archived`), mirroring the
  `defineActivity` actions so audit rows and events stay in lockstep.

Work items:

- `src/events/`:
  - A typed event-type registry (the `defineActivity` pattern — literal action unions per
    domain, so typos fail at compile time) and `DomainEvent { seq, organizationId,
    workspaceId, type, payload, actorUserId, occurredAt }`.
  - `EventLogger` service (mirrors `ActivityLogger`: constructor takes `DBExecutor`) that
    inserts the `domain_events` row and returns it, on the caller's transaction.
  - A post-commit in-process bus: `subscribe(fn)` / `dispatch(event)`, fire-and-forget with
    error logging — consumers (SSE fan-out, webhook enqueue) must never fail a domain
    mutation. Services call `dispatch` only after the transaction commits.
- New `domain_events` table (`src/db/schemas/domainEvents.ts`): append-only (no
  `trackChanges`), `bigserial` seq ordering key, `organization_id` FK (cascade),
  `workspace_id` FK (cascade, NOT NULL — every operational event is workspace-scoped),
  `type` varchar(64), `payload` jsonb, `actor_user_id` text FK (nullable), `occurred_at`
  timestamptz, indexed on `(workspace_id, seq)` and `(type, seq)`. Written **on the
  mutation's transaction**, alongside the `ActivityLogger` row.
- Relationship to `activity_logs` (document in `docs/data-model.md`): audit = human-readable
  diff + rendered summary, always written; events = machine notification, written for
  operational entities. One mutation writes both when both apply — same transaction, no
  shared code path beyond the actor/tenant inputs.
- Channel consumers pulled forward from Phase 9 (see `09-platform-integrations.md` § 1): the
  post-commit bus fans out to the SSE registry and triggers the webhook delivery worker.
  Phase 1+ domains only emit; the channels are already listening.

### 5b. Activity feed read endpoint

The notify-then-fetch model needs a read path for audit context — events say *what changed*;
the feed answers *who changed it and what moved*. Activity logs are currently write-only.

- `ActivityLogsService` (`src/services/activityLogsService.ts`): id-descending feed scoped
  by `workspace_id`, with optional `entityType` / `entityId` filters and cursor pagination
  (`before=` last-seen id, `limit=`).
- `GET /workspace/activity` — workspace-scoped route mounted after both tenant middlewares;
  any workspace member may read (read-equivalent permission, `activity:read`). The
  org-level feed is a later extension, not in this iteration.
- Served by the existing `(workspace_id, id desc)` and `(entity_type, entity_id, id desc)`
  indexes — no new indexes required.

### 6. Workspace settings for money & time

Done 2026-12-10 as columns on `workspaces` (no 1:1 table): `currency` (varchar 3, ISO-4217,
default `USD`, validated as 3 uppercase letters), `timezone` (IANA name, varchar 64, default
`UTC`, validated by asking `Intl.DateTimeFormat` to accept it), `business_day_boundary`
(varchar 5 `HH:MM`, default `00:00`, validated by regex). Editable through the existing
`PATCH /workspaces/{id}` (`workspace:update`), diffed into the `workspace.updated` audit row;
orders, payments, EOD close, and reporting read these instead of hardcoding.

### 7. Test factories

- Extend the existing `src/db/__tests__/helpers/factories.ts` (the shared-helpers location per
  `docs/testing.md`) with bundle helpers that create
  `{ user, organization, workspace, organizationMember, workspaceMember, cookieJar }` in one
  call, so every domain test can arrange tenancy — including an authenticated request — without
  boilerplate. Refactor existing tests to use them where trivial.

## Audit & events

- `workspaceActivity` gained `currency` / `timezone` / `businessDayBoundary` in its diff
  allowlist (settings landed as columns on `workspaces`); no other audit changes.
- The first event producers are the already-landed catalog mutations (categories, tax
  classes): each mutation transaction writes its audit row plus a notification-only
  `domain_events` row, then dispatches post-commit. The scaffold ships with a self-test
  (publish → row visible, rollback → row gone) and the channel consumers (SSE registry,
  webhook enqueue trigger) as its first subscribers.

## API surface

- `GET /workspace/activity` — the workspace activity feed (work item 5b).
- Possibly one new endpoint if ownership transfer is implemented:
  `POST /organizations/{id}/transfer-ownership` (owner-only). Otherwise no new endpoints — this
  phase is machinery, not surface.

## Testing plan

- Tenant middleware zones: a route mounted after the middlewares 401s/403s appropriately and
  receives populated context.
- `requireWorkspaceContext` throws without the middleware, matches path-param organization ids.
- Permission behavior tests: `checkLevelPermissions` / `requireLevelPermissions` with role inputs
  derived from the catalogs (never assertions on the WIP grant lists).
- `domain_events` insertion on a sample transactional service; rollback removes the event row;
  payload stays notification-only (entity id, no diffs/rows); the event type is validated
  against the typed registry.
- Post-commit bus: `dispatch` reaches registered subscribers; a throwing subscriber is logged
  and never fails the mutation.
- Activity feed: workspace scoping (foreign workspace rows never leak), entity filters,
  cursor pagination (`before=` returns the next page, not the first), and route-level 401/403.
- Workspace settings validation (currency format, timezone accepted by `Intl`).
- Factories round-trip in a real test file.

## Definition of done

- [x] All future-mount zones documented in `src/v1/api/index.ts`; `requireWorkspaceContext` and
      the path-param guard available (`requireLevelPermissions` already exists — reuse it).
- [x] Permission catalog declared for all eight domains, with behavior tests derived from it.
- [x] Remaining `docs/data-model.md` § Known gaps closed: missing indexes added, the
      at-least-one-owner invariant enforced.
- [x] `domain_events` table migrated; scaffold published/subscribe works in a transaction test.
- [x] Activity feed endpoint live (`GET /workspace/activity`) with tests; catalog mutations
      emit their first `domain_events` rows, and the channel consumers (SSE
      `GET /workspace/events`, webhook enqueue + delivery worker with signed payloads,
      retries, dead-letter, redelivery — the Phase 9 § 1 decisions, pulled forward) are
      listening.
- [x] Workspace currency/timezone/business-day settings exist and are validated.
- [x] Test factories exist and are used by at least one existing suite.
- [x] `bun run typecheck` and `bun run test` pass; `docs/data-model.md` / `docs/api.md` updated.
