# API

Base URL: `/api/v1`. The OpenAPI document is served at `/api/v1/doc` and the interactive Swagger
UI at `/api/v1/doc/ui`.

## Conventions

- **Contract first.** Every endpoint is defined with `createRoute({ method, path, tags, request,
  responses })` and registered with `router.openapi(route, handler)`. Every status code is
  documented, including errors, using `errorResponseSchema`.
- **Validation.** Handlers read validated input via `c.req.valid("json" | "param" | "query" |
  "form")` — `form` for multipart file uploads.
- **Zod import site.** Always `import { z } from "@hono/zod-openapi"`, never from `zod`, so schemas
  work in OpenAPI documents and support `.openapi({ example })`. File fields need an explicit
  `.openapi({ type: "string", format: "binary" })` for document generation.
- **Status codes.** Use `StatusCodes` from `http-status-codes`, not numeric literals.
- **Session identity.** User ids come from the session context (`getContextUser(c)` /
  `getContextSession(c)`, typed as `{ Variables: AuthContext }`), never from the request body.
- **Tenancy.** Sessions carry no tenant. Handlers resolve the organization/workspace from the
  request (id param today; `x-organization-id` / `x-workspace-id` headers once the tenant
  middlewares are consumed) and authorize against membership rows — never client input.

### Error format

All errors share one shape (`errorResponseSchema` in `src/v1/utils/apiErrorResponse.ts`):

```json
{
  "message": "resource not found",
  "code": "NOT_FOUND",
  "description": "optional"
}
```

| Status | Source |
| --- | --- |
| 400 | Validation or expected failure mapped by the handler |
| 401 | `authMiddleware` (`NOT_SIGNED_IN`), sign-in failures |
| 403 | `ForbiddenError` (tenant headers, missing permission) |
| 404 | `NotFoundError` — also used to hide existence from non-members |
| 409 | `ConflictError` (e.g. username taken) |
| 500 | `InternalError` / unhandled errors (logged by the global `onError`) |

### File uploads

Multipart bodies with a `z.file().mime([...]).max(bytes)` field; saved via an `AssetStorage`
instance configured per location (`subPath`, allowed MIME types, max size). Currently: images
(png/jpeg/webp, max 2 MB) under `static/organizations/logos` and `static/users/images`, served
publicly from `/static/*`. `save` returns `{ ok: false, error }` for expected failures — mapped to
a 400 with `createErrorResponse`; a failed removal of a replaced file is logged, never fails the
request.

### Money, quantities, and the inventory ledger

Money stays integer minor units everywhere (`costPerBaseUnit`, `unitCost`). Quantities are
`numeric(14,4)` (fractional grams/liters are normal) but the stock ledger stores every movement
already **normalized to the ingredient's base unit**, converted at write time through the
workspace's explicit `unit_conversions` rows — a unit pair without a declared conversion is a
409, never a silent assumption, and the inverse of a declared row is never implied. On-hand stock
is a projection (the SQL sum of signed movements), never stored; a mistaken entry is corrected by
a counter-movement with a reason, never an update.

### Router order (`src/v1/api/index.ts`)

Public routes → `/doc` → auth routes → `use(authMiddleware)` → protected routes →
`use(organizationMemberMiddleware)` → organization-scoped invitation and user-creation routes →
`use(workspaceRoleMiddleware)` → workspace-scoped catalog routes → `notFound`/`onError`.
A mount only sees middlewares registered before it.

## Endpoint catalog

### Public

| Method | Path | Description |
| --- | --- | --- |
| GET | `/health` | Liveness check → `{ message }`. |
| POST | `/auth/sign-up/email` | Sign up with email/password (+ username, firstName, lastName) → `{ token, user }`, session cookies set. |
| POST | `/auth/sign-in/email` | Sign in → `{ redirect, token, url?, user }`, session cookies set. |
| POST | `/auth/sign-out` | Revoke the current session, clear cookies → `{ success }`. |
| POST | `/auth/change-password` | Change password (requires current; revokes other sessions with `revokeOtherSessions`) → `{ token?, user }`. |
| GET | `/auth/sessions` | The signed-in user's active (non-expired) sessions, one per signed-in device → `{ sessions: [{ id, createdAt, updatedAt, expiresAt, ipAddress, userAgent, isCurrent }] }`; `isCurrent` marks the calling device. The raw session token is never exposed. 401 when not signed in. |
| POST | `/auth/sessions/revoke` | Revoke one of the caller's active sessions by id (`{ id }`) → 200 `{ success }`; revoking the current session signs this device out (cookie cleared). 404 when no active session with that id belongs to the caller; 401 when not signed in. |
| POST | `/auth/account` | One-shot account setup: sign up, create the organization (caller as `owner`) and a default workspace (caller as workspace `admin`) → 201 `{ user, organization, workspace }`. |

**Advisory session management.** There is no server-side cap on concurrent sessions: every
sign-in (`POST /auth/sign-in/email`, `POST /auth/sign-up/email`, `POST /auth/account`) succeeds and
creates a new session row. Device limits are a UI concern — the client lists sessions and warns at
its own threshold, offering revocation via `POST /auth/sessions/revoke`. Users self-manage devices
from any signed-in session; untouched sessions hard-expire 24h after their last refresh.

### Signed in (after `authMiddleware`)

| Method | Path | Description |
| --- | --- | --- |
| GET | `/permissions` | Static permission catalog grouped by level and role: `{ levels: { organization: { roles: { owner: [...], admin: [...], member: [] } }, workspace: { roles: { admin: [...], member: [] } } } }`, derived live from the role-permission maps the API enforces against (`src/utils/roles-permissions/`). Needs a session but no tenant headers; mounted before the tenant middlewares. |
| GET | `/organizations` | List the session user's organizations, newest first. |
| GET | `/organizations/{id}` | Organization + the caller's membership row; 404 when not a member. |
| GET | `/organizations/{id}/members` | The organization's members, oldest join first. Members get each row joined with the organization, the member's user row, and the user who added them (`addedByUser`, null when unknown); signed-in non-members get a limited view with only `firstName`, `lastName`, and `email` per member; 404 when the organization does not exist. |
| PATCH | `/organizations/{id}` | Update name/logo/description; requires `organization:update` (403 otherwise); name change regenerates the slug. |
| PATCH | `/organizations/{id}/members/{memberId}` | Change a member's organization role; for now only the organization owner may change roles (403 otherwise), and owners cannot change their own role. Demoting the organization's only owner is a 409 (an organization always keeps at least one owner, enforced in the service on the mutation's transaction). 404 when the organization is unknown/not a member, or the membership is unknown or belongs to another organization; writes an `organization_member.updated` audit row. |
| DELETE | `/organizations/{id}/members/{memberId}` | Remove a member's organization membership; for now only the organization owner may remove members (403 otherwise), and owners cannot remove their own membership. Removing the organization's only owner is a 409 (an organization always keeps at least one owner, enforced in the service on the mutation's transaction). 404 when the organization is unknown/not a member, or the membership is unknown or belongs to another organization; writes an `organization_member.deleted` audit row. |
| PUT | `/organizations/{id}/logo` | Multipart image (png/jpeg/webp ≤ 2 MB); requires `organization:update`; replaces and deletes the previous logo file. |
| POST | `/organizations/account` | Create an organization + default workspace for the signed-in user (same orchestrator as `POST /auth/account`) → 201 `{ organization, workspace }`. |
| GET | `/users/info` | The session user's profile. |
| PATCH | `/users/info` | Update name/firstName/lastName/username/image; username uniqueness → 409. |
| PUT | `/users/image` | Multipart image (png/jpeg/webp ≤ 2 MB); replaces and deletes the previous image file. |
| GET | `/workspaces` | Workspaces the caller can reach: those they hold a workspace membership for, plus every workspace of an organization they own; newest first, each joined with its organization and membership row. |
| POST | `/workspaces` | Create a workspace in the body's organization (server-generated slug; creator becomes its workspace admin); requires `workspace:create` at organization level from the caller's membership row; 404 when the organization is unknown or not the caller's, writes a `workspace.created` audit row. |
| GET | `/workspaces/{id}` | Workspace + its organization + the caller's organization membership row + workspace membership row (null when not a workspace member); 404 when not an organization member. |
| PATCH | `/workspaces/{id}` | Update name, description, and/or money-time settings (`currency` ISO-4217, `timezone` IANA, `businessDayBoundary` `HH:MM`); requires `workspace:update` checked at `organizationWorkspace` level (org owner or workspace admin). Name change regenerates the slug; a request where no submitted field differs returns the current row without writing; orders/payments/EOD/reporting read the settings instead of hardcoding. Writes a `workspace.updated` audit row diffed over name/slug/description/settings. |
| GET | `/workspaces/{id}/members` | The workspace's memberships, oldest join first, each joined with the workspace, its organization, the member's user row (through the underlying organization membership), and the user who added them (`addedByUser`, null when unknown); 404 when the workspace is unknown or outside the caller's organizations. |
| POST | `/workspaces/{id}/members` | Add an organization member of the workspace's organization to the workspace with a role (default `member`); requires `workspace:member:add` at `organizationWorkspace` level (workspace admin, with org owner holding workspace admin implicitly). 404 when the workspace is unknown/not reachable, or the user is not a member of its organization; 409 when the user is already a workspace member; writes a `workspace_member.created` audit row. |
| PATCH | `/workspaces/{id}/members/{memberId}` | Change a member's workspace role; requires `workspace:member:update` at `organizationWorkspace` level (workspace admin, with org owner holding workspace admin implicitly), and callers cannot change their own role (403 otherwise). 404 when the workspace is unknown/not reachable, or the membership is unknown or belongs to another workspace; writes a `workspace_member.updated` audit row. |
| DELETE | `/workspaces/{id}/members/{memberId}` | Remove a workspace membership; requires `workspace:member:remove` at `organizationWorkspace` level (workspace admin, with org owner holding workspace admin implicitly), and callers cannot remove their own membership (403 otherwise). 404 when the workspace is unknown/not reachable, or the membership is unknown or belongs to another workspace; writes a `workspace_member.deleted` audit row. |
| DELETE | `/workspaces/{id}/members/me` | Leave the workspace: removes the caller's own membership, authorized by holding it (no permission grant). 403 when the caller has no workspace membership row or is the workspace's sole explicit admin (organization owners may leave — they keep the implicit admin through their organization role); 404 when the workspace is unknown/not reachable; writes a `workspace_member.left` audit row. |
| GET | `/invitations` | Invitations addressed to the session user's email (their inbox), newest first, each joined with the inviting organization and the inviter; optional `?status=` filter. Mounted before the tenant middlewares, so no tenant header is needed. |
| POST | `/organizations/{organizationId}/invitations/{invitationId}/accept` | Accept a pending invitation addressed to the session user → 200 `{ invitation, member }` (membership created as plain `member`, invitation flipped to `accepted`). Mounted before the tenant middlewares — the invitee is usually not a member yet, so no tenant header; the case-insensitive email match authorizes the caller. 403 when addressed to another email; 404 when no such invitation in the organization; 409 when it is not pending (including lazily expired) or the invitee is already a member. |
| POST | `/organizations/{organizationId}/invitations/{invitationId}/decline` | Decline a pending invitation addressed to the session user → 200 `{ invitation }` with status `declined` (rows are kept as history, no membership created); frees the invitee's email for a new pending invitation. Mounted before the tenant middlewares like accept — the case-insensitive email match authorizes the caller. 403 when addressed to another email; 404 when no such invitation in the organization; 409 when it is not pending (including lazily expired). |
| GET | `/organization/invitations` | The active organization's invitations (from `x-organization-id`), newest first, each joined with the organization and the inviter; optional `?status=` filter. Mounted after `organizationMemberMiddleware`; permission `organization:invitation:read` enforced by `requireLevelPermissions`; 403 when not a member or not permitted. |
| POST | `/organization/invitations` | Create a pending invitation `{ invitedUserEmail }` for the active organization (`x-organization-id`); email normalized lowercase, server-set 7-day expiry, inviter from the session. Permission `organization:member:invite`; 403 when not a member or not permitted; 409 when the email is already a member or an invitation is already pending. |
| POST | `/organization/invitations/{invitationId}/revoke` | Revoke a pending invitation of the active organization → 200 `{ invitation }` with status `revoked` (rows are kept as history); frees the invitee's email for a new pending invitation. Revoker from the session. Permission `organization:invitation:revoke`; 403 when not a member or not permitted; 404 when no such invitation in the organization; 409 when it is not pending (including lazily expired). |
| POST | `/organization/users` | Create a user account on behalf of the active organization (`x-organization-id`): user + email/password credential, then the organization membership (plain `member`) — plus a workspace membership (plain `member`) when a `workspaceId` of that organization is supplied — all in one transaction → 201 `{ user, member, workspaceMember }`. The caller provides the initial password; the created user signs in with it. Creator from the session. Permission `organization:user:create` (owner and org admin); 403 when not a member or not permitted; 404 when the workspace is outside the organization or unknown; 409 when the email or username already belongs to a user. |

### Tenant middlewares

`organizationMemberMiddleware` and `workspaceRoleMiddleware` are registered after the current
domain mounts. The organization-scoped invitation routes are mounted between the two
`use(...)` lines: they require the `x-organization-id` header, get the caller's membership row
on the context (`userOrganizationMember`), and enforce permissions with
`requireLevelPermissions` declared per route. Modules mounted after the second `use(...)` line
additionally require the `x-workspace-id` header and receive the workspace role context
(`userWorkspaceMemberRole`); `getContextWorkspaceRole` returns `undefined` when that middleware
has not run, so organization-level checks stay usable without it. The catalog category routes
are the first such mount.

### Workspace-scoped (after both tenant middlewares)

Both tenant headers are required — `organizationMemberMiddleware` resolves the organization
membership and `workspaceRoleMiddleware` the effective workspace role before the handler runs.
The workspace is addressed only through the `x-workspace-id` header — no path param, so the
header is the single source of truth. Permissions are enforced per route with
`requireLevelPermissions` at `organizationWorkspace` level: organization owners (implicit
workspace `admin`) and workspace `admin`s pass; workspace `member`s get 403 until granted.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/workspace/activity` | The active workspace's activity feed (audit rows), id-descending; filterable to one entity via `?entityType=&entityId=` and paginated with `?before=` (last-seen id from the previous page) + `?limit=` (default 50, max 100). The human-readable context clients fetch after receiving a domain event notification. Organization-level audit rows (`workspace_id` null) never appear. Permission `activity:read` — every workspace role holds it. |
| GET | `/workspace/catalog/categories` | The active workspace's menu categories, position ordered, archived included (back-office read). Permission `catalog:read`. |
| POST | `/workspace/catalog/categories` | Create a category, appended at max position + 1 → 201 `{ category }`; writes a `catalog_category.created` audit row. Permission `catalog:category:create`; 409 when the name is already used in the workspace. |
| PATCH | `/workspace/catalog/categories/reorder` | Rewrite positions from a full ordered id list (`{ categoryIds }`) → 200 `{ categories }` in the new order; one `catalog_category.updated` audit row per moved category. Permission `catalog:category:update`; 409 when the list does not match the workspace's categories. |
| PATCH | `/workspace/catalog/categories/{categoryId}` | Update name/description/isActive → 200 `{ category }`; no-change returns the current row without an audit row, otherwise writes a `catalog_category.updated` audit row with the field diff. Permission `catalog:category:update`; 404 when the category is not in this workspace; 409 when renaming to a used name. |
| DELETE | `/workspace/catalog/categories/{categoryId}` | Archive the category (`is_active = false`, rows are kept referenceable) → 200 `{ category }`; idempotent; writes a `catalog_category.archived` audit row on the first archive. Permission `catalog:category:delete`; 404 when the category is not in this workspace. |
| GET | `/workspace/catalog/tax-classes` | The active workspace's tax classes, oldest created first. Permission `catalog:read`. |
| POST | `/workspace/catalog/tax-classes` | Create a named tax rate (`{ name, rate, isDefault? }`, rate in basis points) → 201 `{ taxClass }`; the first class of a workspace becomes the default, `isDefault: true` promotes the new class and demotes the previous default; writes a `tax_class.created` audit row. Permission `catalog:tax:create`; 409 when the name is already used in the workspace. |
| PATCH | `/workspace/catalog/tax-classes/{taxClassId}` | Update name/rate/isDefault → 200 `{ taxClass }`; `isDefault: true` promotes and demotes the old default, unsetting the default on the current default is a 409 (promote another class instead); no-change returns the current row without an audit row, otherwise writes a `tax_class.updated` audit row with the field diff. Permission `catalog:tax:update`; 404 when the class is not in this workspace; 409 on a used name or illegal default unset. |
| DELETE | `/workspace/catalog/tax-classes/{taxClassId}` | Hard-delete the class (no archive flag) → 200 `{ taxClass }`; deleting the default promotes the oldest remaining class on the same transaction with its own `tax_class.updated` audit row; writes a `tax_class.deleted` audit row. Permission `catalog:tax:delete`; 404 when the class is not in this workspace. |
| GET | `/workspace/catalog/stations` | The active workspace's kitchen stations, position order. Permission `catalog:read`. |
| POST | `/workspace/catalog/stations` | Create a named prep station (`{ name }`) → 201 `{ station }`, appended at max position + 1; writes a `kitchen_station.created` audit row and a `catalog.station.created` event. Permission `catalog:station:create`; 409 when the name is already used in the workspace. |
| PATCH | `/workspace/catalog/stations/{stationId}` | Rename the station → 200 `{ station }`; no-change returns the current row without an audit row, otherwise writes a `kitchen_station.updated` audit row with the field diff. Permission `catalog:station:update`; 404 when the station is not in this workspace; 409 on a used name. |
| DELETE | `/workspace/catalog/stations/{stationId}` | Hard-delete the station → 200 `{ station }`; items routed to it lose their routing (set-null FK); writes a `kitchen_station.deleted` audit row. Permission `catalog:station:delete`; 404 when the station is not in this workspace. |
| GET | `/workspace/catalog/items` | The active workspace's menu items, position order (oldest created breaks ties), optionally narrowed by `?categoryId=`, `?active=true\|false`, and `?q=` (case-insensitive name search); `?limit=`/`?offset=` paginate (default 50, max 100) and `total` is the unpaginated match count. Permission `catalog:read`. |
| POST | `/workspace/catalog/items` | Create a sellable item (`{ name, basePrice, description?, categoryId?, taxClassId?, stationId? }`, `basePrice` integer minor units, e.g. 1250 = $12.50) → 201 `{ item }`, appended within the category bucket; writes a `menu_item.created` audit row and a `catalog.item.created` event. Permission `catalog:item:create`; 400 on a negative or non-integer price; 404 when a referenced category/tax class/station is not in this workspace. |
| GET | `/workspace/catalog/items/{itemId}` | The item scoped to the active workspace → `{ item }`. Permission `catalog:read`; 404 when the item is not in this workspace. |
| PATCH | `/workspace/catalog/items/{itemId}` | Update name/description/basePrice/category/tax class/station/isActive → 200 `{ item }`; a null reference id clears it; no-change returns the current row without an audit row, otherwise writes a `menu_item.updated` audit row with the field diff. Permission `catalog:item:update`; 404 for an item or a referenced row not in this workspace. |
| PUT | `/workspace/catalog/items/{itemId}/image` | Multipart image upload (png/jpeg/webp, ≤ 2 MB) → 200 `{ item, previousImage }`; the file is stored under `static/workspaces/{workspaceId}/items` and the replaced file removed (a failed removal never fails the request); writes a `menu_item.updated` audit row (diff over `image`). Permission `catalog:item:update`; 400 on an unsupported type or oversized file; 404 when the item is not in this workspace. |
| DELETE | `/workspace/catalog/items/{itemId}` | Archive the item (`is_active = false`, rows stay referenceable by future orders) → 200 `{ item }`; idempotent; writes a `menu_item.archived` audit row. Permission `catalog:item:delete`; 404 when the item is not in this workspace. |
| POST | `/workspace/catalog/items/{itemId}/sold-out` | Mark the item sold out (the 86 switch), optionally with `{ until }` (ISO 8601 — after it passes the item is orderable again without a write; without it, sold out until restocked) → 200 `{ item }`; re-marking with the same expiry is a no-op; writes a `menu_item.sold_out` audit row and a `catalog.item.sold_out` event — the propagation hook ordering channels subscribe to. Permission `catalog:item:update`; 400 on an invalid `until`; 404 when the item is not in this workspace. |
| DELETE | `/workspace/catalog/items/{itemId}/sold-out` | Restock the item, clearing the sold-out flag and its expiry → 200 `{ item }`; idempotent; writes a `menu_item.restocked` audit row and a `catalog.item.restocked` event. Permission `catalog:item:update`; 404 when the item is not in this workspace. |
| GET | `/workspace/catalog/items/{itemId}/variants` | The item's variants, position order. Permission `catalog:read`; 404 when the item is not in this workspace. |
| POST | `/workspace/catalog/items/{itemId}/variants` | Create a named variant (`{ name, priceDelta, isDefault? }`, delta in signed integer minor units — negatives legal, the resolved price clamps at resolution time) → 201 `{ variant }`; the item's first variant is always the default, `isDefault: true` promotes and demotes the previous default; appends at max position + 1; writes an `item_variant.created` audit row and a `catalog.item_variant.created` event. Permission `catalog:item:create`; 404 when the item is not in this workspace; 409 when the name is already used on the item. |
| PATCH | `/workspace/catalog/items/{itemId}/variants/{variantId}` | Update name/priceDelta/isDefault → 200 `{ variant }`; `isDefault: true` promotes and demotes, unsetting the default on the current default is a 409 (promote another variant instead); no-change returns the current row without an audit row, otherwise writes an `item_variant.updated` audit row with the field diff. Permission `catalog:item:update`; 404 when the item or variant is not in scope; 409 on a used name or illegal default unset. |
| DELETE | `/workspace/catalog/items/{itemId}/variants/{variantId}` | Hard-delete the variant (no archive flag) → 200 `{ variant }`; when the default goes, the oldest remaining variant is promoted with its own audit row and event. Permission `catalog:item:delete`; 404 when the item or variant is not in scope. |
| GET | `/workspace/catalog/modifier-groups` | The active workspace's modifier groups, oldest created first (archived included). Permission `catalog:read`. |
| POST | `/workspace/catalog/modifier-groups` | Create a reusable choice set (`{ name, minSelects?, maxSelects? }`; min > 0 makes the group required, max null = unlimited) → 201 `{ modifierGroup }`; writes a `modifier_group.created` audit row and a `catalog.modifier_group.created` event. Permission `catalog:modifier:create`; 409 on a used name or min exceeding max. |
| PATCH | `/workspace/catalog/modifier-groups/{groupId}` | Update name/rules/isActive → 200 `{ modifierGroup }`; merged rules must keep min ≤ max (409 otherwise); no-change returns the current row without an audit row. Permission `catalog:modifier:update`; 404 when the group is not in this workspace. |
| DELETE | `/workspace/catalog/modifier-groups/{groupId}` | Archive the group (is_active = false; attachments and nesting edges stay, the composite menu skips inactive groups) → 200 `{ modifierGroup }`; idempotent. Permission `catalog:modifier:delete`; 404 when the group is not in this workspace. |
| GET | `/workspace/catalog/modifier-groups/{groupId}/modifiers` | The group's modifiers, position order (archived included). Permission `catalog:read`; 404 when the group is not in this workspace. |
| POST | `/workspace/catalog/modifier-groups/{groupId}/modifiers` | Create an option (`{ name, priceDelta }`, signed integer minor units — negatives legal, the resolved price clamps at resolution time) → 201 `{ modifier }`, appended at max position + 1; writes a `modifier.created` audit row and a `catalog.modifier.created` event. Permission `catalog:modifier:create`; 404 when the group is not in this workspace; 409 on a used name. |
| PATCH | `/workspace/catalog/modifier-groups/{groupId}/modifiers/{modifierId}` | Update name/priceDelta/isActive → 200 `{ modifier }`; no-change returns the current row without an audit row. Permission `catalog:modifier:update`; 404 when the group or modifier is not in scope; 409 on a used name. |
| DELETE | `/workspace/catalog/modifier-groups/{groupId}/modifiers/{modifierId}` | Archive the modifier (is_active = false; rows stay referenceable by future orders) → 200 `{ modifier }`; idempotent. Permission `catalog:modifier:delete`; 404 when the group or modifier is not in scope. |
| GET | `/workspace/catalog/modifier-groups/{groupId}/children` | The group's nested child groups with their nesting rows, position order. Permission `catalog:read`; 404 when the group is not in this workspace. |
| POST | `/workspace/catalog/modifier-groups/{groupId}/children` | Nest `{ childGroupId }` under the group → 201 `{ nesting }`; guards (each a 409): no self-nesting, no cycles, chains capped at three groups, one edge per pair. Writes a `modifier_group.nested` audit row (entity: the child, summary naming both) and a `catalog.modifier_group.nested` event. Permission `catalog:modifier:create`; 404 when either group is not in this workspace. |
| DELETE | `/workspace/catalog/modifier-groups/{groupId}/children/{childGroupId}` | Remove the nesting edge → 200 `{ nesting }`; writes a `modifier_group.unnested` audit row and a `catalog.modifier_group.unnested` event. Permission `catalog:modifier:delete`; 404 when the parent or edge is missing. |
| GET | `/workspace/catalog/items/{itemId}/modifier-groups` | The item's attached groups with their full rows, position order (archived included). Permission `catalog:read`; 404 when the item is not in this workspace. |
| POST | `/workspace/catalog/items/{itemId}/modifier-groups` | Attach `{ modifierGroupId }` to the item → 201 `{ attachment }`, appended at max position + 1; item and group must share the workspace. Writes a `modifier_group.attached` audit row (entity: the group, summary naming the item) and a `catalog.modifier_group.attached` event. Permission `catalog:modifier:create`; 404 when the item or group is not in this workspace; 409 when the pair is already attached. |
| DELETE | `/workspace/catalog/items/{itemId}/modifier-groups/{groupId}` | Detach the group from the item → 200 `{ attachment }`; writes a `modifier_group.detached` audit row and a `catalog.modifier_group.detached` event. Permission `catalog:modifier:delete`; 404 when the item or attachment is missing. |
| GET | `/workspace/catalog/items/{itemId}/availability` | The item's recurring orderable windows, oldest created first; interpreted in the workspace timezone at read time, an item with no windows is always available time-wise. Permission `catalog:read`; 404 when the item is not in this workspace. |
| POST | `/workspace/catalog/items/{itemId}/availability` | Create a window (`{ daysOfWeek, startTime, endTime, effectiveFrom?, effectiveUntil? }` — days 0-6 with 0 = Sunday, times HH:MM, dates YYYY-MM-DD inclusive) → 201 `{ window }`; endTime before startTime wraps midnight with daysOfWeek naming the start day, an equal pair is rejected as zero-length. Windows are immutable — change is delete and recreate. Writes an `availability_window.created` audit row and a `catalog.availability_window.created` event. Permission `catalog:availability:create`; 404 when the item is not in this workspace. |
| DELETE | `/workspace/catalog/items/{itemId}/availability/{windowId}` | Hard-delete the window → 200 `{ window }`; the item becomes available per its remaining windows, or always when none remain. Writes an `availability_window.deleted` audit row and a `catalog.availability_window.deleted` event. Permission `catalog:availability:delete`; 404 when the item or window is not in scope. |
| GET | `/workspace/catalog/menu` | **The composite POS menu** — one snapshot clients poll: active categories in position order, each with its active, currently-orderable items (position order) carrying every variant and every reachable modifier group — flat by parent (`parentGroupId` + `depth`) with the group's active modifiers — plus the workspace's currency, timezone, and a generatedAt stamp. Availability-filtered: archived rows never leak, an unexpired 86 is out, an item outside all of its windows (workspace timezone) is out, categories with no orderable items are dropped; prices stay raw deltas (order validation resolves server-side). Permission `catalog:read`. |
| GET | `/workspace/events` | SSE stream of the active workspace's domain events. Message `id` = event seq (the reconnect cursor); `data` carries the envelope `{ id, type, workspaceId, occurredAt, payload }` — payloads are notification-only, refetch state through normal GETs. `?since=<seq>` (or EventSource's automatic `Last-Event-ID`) replays the backlog, oldest first, then live fan-out; without a cursor the stream starts live-only. A `: keep-alive` comment every 25s holds the connection. Native EventSource cannot set headers, so consumers drive this with a fetch-based/polyfill client that sends the session cookie and tenant headers. Permission `event:read` — every workspace role holds it. |
| GET | `/workspace/webhooks` | The active workspace's webhook subscriptions (public shape — secrets are never included). Permission `webhook:manage` (workspace `admin` / org owner). |
| POST | `/workspace/webhooks` | Register an http(s) target (`{ url, eventTypes?, isActive? }`, `eventTypes` validated against the event registry, empty = all) → 201 `{ subscription, secret }`. The signing secret is generated server-side, stored AES-256-GCM encrypted, and returned exactly once — never again. Only events committed after creation are delivered. Permission `webhook:manage`; 400 on a non-http(s) url or unknown event type. |
| PATCH | `/workspace/webhooks/{id}` | Update url / eventTypes / isActive → 200 `{ subscription }`; no-change returns the current row without an audit row. The secret cannot be rotated here (Phase 9). Permission `webhook:manage`; 404 when the subscription is not in this workspace. |
| DELETE | `/workspace/webhooks/{id}` | Hard-delete the subscription (deliveries cascade) → 200 `{ subscription }`. Permission `webhook:manage`; 404 when the subscription is not in this workspace. |
| GET | `/workspace/webhooks/{id}/deliveries` | The subscription's delivery rows, newest event first, with status (`pending` / `delivered` / `dead_letter`), attempts, next attempt time, last response code, and the event type; paginated with `?before=<event seq>` + `?limit=` (default 50, max 100). Permission `webhook:manage`; 404 when the subscription is not in this workspace. |
| POST | `/workspace/webhooks/{id}/deliveries/{deliveryId}/redeliver` | Reset one delivery for another round (pending, attempts 0, due immediately — the ~5s worker poll fires it) → 200 `{ delivery }`; already-pending rows are returned untouched (idempotent on the unique subscription + event seq). Permission `webhook:manage`; 404 for unknown subscription/delivery ids or another workspace's rows. |
| GET | `/workspace/inventory/ingredients` | The active workspace's ingredients, name ordered, archived included. Permission `inventory:read`. |
| POST | `/workspace/inventory/ingredients` | Create an ingredient (`{ name, baseUnit, costPerBaseUnit?, supplierId? }`, `baseUnit` ∈ gram/ml/each — every ledger quantity is stored in it, `costPerBaseUnit` integer minor units, default 0) → 201 `{ ingredient }`; writes an `ingredient.created` audit row and an `inventory.ingredient.created` event. Permission `inventory:ingredient:create`; 409 on a used name; 404 when the supplier is not in this workspace. |
| PATCH | `/workspace/inventory/ingredients/{ingredientId}` | Update name/baseUnit/cost/supplier/isActive → 200 `{ ingredient }`; changing the base unit reinterprets the whole ledger, so it is a 409 while any stock movement exists; no-change returns the current row without an audit row, otherwise writes an `ingredient.updated` audit row with the field diff and an `inventory.ingredient.updated` event. Permission `inventory:ingredient:update`; 404 for the ingredient or a referenced supplier not in this workspace; 409 on a used name. |
| DELETE | `/workspace/inventory/ingredients/{ingredientId}` | Delete when nothing references the row; archive (`is_active = false`) when a movement, recipe line, purchase order line, or count line still points at it — the response's `is_active` shows which happened → 200 `{ ingredient }`; idempotent on archived rows. Writes an `ingredient.deleted` or `ingredient.archived` audit row plus the matching event. Permission `inventory:ingredient:delete`; 404 when the ingredient is not in this workspace. |
| GET | `/workspace/inventory/unit-conversions` | The active workspace's explicit unit conversions (1 from_unit = factor to_unit), from-unit first. Permission `inventory:read`. |
| POST | `/workspace/inventory/unit-conversions` | Declare a conversion (`{ fromUnit, toUnit, factor > 0 }`) → 201 `{ conversion }`; exact-direction only — the inverse is never assumed, so declare both directions when both are needed; writes a `unit_conversion.created` audit row (no event — config). Permission `inventory:ingredient:update` (ingredient-domain config); 400 when a unit converts to itself (identity is implicit); 409 when the pair is already declared. |
| DELETE | `/workspace/inventory/unit-conversions/{conversionId}` | Delete the conversion row → 200 `{ conversion }`; past movements stay normalized (the ledger converts at write time), but future quantities in the deleted unit pair are 409s until a replacement is declared; writes a `unit_conversion.deleted` audit row. Permission `inventory:ingredient:update`; 404 when the conversion is not in this workspace. |
| GET | `/workspace/inventory/stock` | **The on-hand projection** — never stored, the SQL sum of signed movements per ingredient, joined with par levels; archived ingredients included (their stock is real). `?belowPar=true` keeps only ingredients at or below their reorder threshold (no par row → never matches). Permission `inventory:read`. |
| POST | `/workspace/inventory/waste` | Record waste (`{ ingredientId, quantity, unit, reason }`, positive magnitude, reason mandatory) → 201 `{ movement }`; the quantity is converted into the ingredient's base unit through the workspace's explicit conversions and appended as a signed negative `waste` movement with an `inventory.movement.recorded` event on the same transaction. Permission `inventory:waste:record` — the sensitive ledger path, admin-only until Phase 7; 404 for a foreign ingredient; 409 when no conversion covers the unit pair. |
| POST | `/workspace/inventory/adjustments` | Record a manual adjustment (`{ ingredientId, quantity, unit, reason }`, quantity **signed** — positive adds, negative removes, reason mandatory) → 201 `{ movement }`; the append-only correction path (mistakes are counter-movements, never updates). Permission `inventory:adjust:create` — admin-only until Phase 7; same 404/409 semantics as waste. |
| GET | `/workspace/inventory/suppliers` | The active workspace's suppliers, name ordered, archived included. Permission `inventory:read`. |
| POST | `/workspace/inventory/suppliers` | Create a supplier (`{ name, email?, phone?, notes? }`) → 201 `{ supplier }`; writes a `supplier.created` audit row and an `inventory.supplier.created` event. Permission `inventory:supplier:create`; 409 on a used name. |
| PATCH | `/workspace/inventory/suppliers/{supplierId}` | Update name/contact/notes/isActive → 200 `{ supplier }`; suppliers are never hard-deleted through the api — deactivate with `isActive: false` (purchase orders keep addressing them). No-change returns the current row without an audit row, otherwise writes a `supplier.updated` audit row with the field diff and an `inventory.supplier.updated` event. Permission `inventory:supplier:update`; 404 when the supplier is not in this workspace; 409 on a used name. |
| GET | `/workspace/inventory/purchase-orders` | The active workspace's purchase orders, newest first, with supplier names (lines on the by-id read). Permission `inventory:read`. |
| POST | `/workspace/inventory/purchase-orders` | Create a draft order (`{ supplierId, expectedAt?, reference?, lines: [{ ingredientId, quantity, unit, unitCost }] }`, per-line cost in integer minor units of the line's unit) → 201 `{ purchaseOrder }` with its lines; every line's unit must convert to the ingredient's base unit (validated now so receive can never fail), an ingredient appears at most once; writes a `purchase_order.created` audit row and an `inventory.purchase_order.created` event. Permission `inventory:purchase:create`; 404 for a foreign supplier/ingredient; 409 on a duplicate line ingredient or a missing conversion. |
| GET | `/workspace/inventory/purchase-orders/{purchaseOrderId}` | The order with its lines (ordered + received quantities per line). Permission `inventory:read`; 404 when the order is not in this workspace. |
| POST | `/workspace/inventory/purchase-orders/{purchaseOrderId}/send` | Move a draft order to `sent` → 200 `{ purchaseOrder }`; re-sending a sent order is a no-op. Writes a `purchase_order.sent` audit row and an `inventory.purchase_order.sent` event. Permission `inventory:purchase:update`; 409 from any other status. |
| POST | `/workspace/inventory/purchase-orders/{purchaseOrderId}/receive` | Record a delivery (`{ lines: [{ lineId, quantity }] }` — the **additional** amount received now per line, in the line's ordered unit) → 200 `{ purchaseOrder }` with updated lines. Allowed while `sent` or `received` (partial receives accumulate until closed); the first receive flips the status to `received` and stamps `receivedAt`; over-receiving is allowed — the ledger is the truth. Each call appends one `receipt` movement per line through the ledger writer (converted to the base unit, per-line cost normalized to a per-base-unit integer rounded half-up) with its `inventory.movement.recorded` event, all on one transaction with the `purchase_order.received` audit row and event. Permission `inventory:purchase:update`; 404 when the order or a received line is not in this workspace; 409 from draft/closed/cancelled. |
| POST | `/workspace/inventory/purchase-orders/{purchaseOrderId}/close` | Close a received order (the bookkeeping end state; further receives refused) → 200 `{ purchaseOrder }`; re-closing is a no-op. Writes a `purchase_order.closed` audit row and an `inventory.purchase_order.closed` event. Permission `inventory:purchase:update`; 409 from any other status. |
| POST | `/workspace/inventory/purchase-orders/{purchaseOrderId}/cancel` | Cancel a draft or sent order — never one already receiving goods → 200 `{ purchaseOrder }`; re-cancelling is a no-op. Writes a `purchase_order.cancelled` audit row and an `inventory.purchase_order.cancelled` event. Permission `inventory:purchase:update`; 409 from received/closed. |
| GET | `/workspace/inventory/recipes` | Recipe versions: without `?menuItemId=` the workspace's current versions only (every item/variant scope), item-name ordered; with `?menuItemId=` every version of that item's scopes, newest version first (`?variantId=` narrows to one scope). Permission `inventory:read`. |
| POST | `/workspace/inventory/recipes` | Create the **next** recipe version for an item/variant scope (`{ menuItemId, variantId?, yieldQty, ingredients: [{ ingredientId, quantity, unit, wastePercent? }] }`, `variantId` null = all variants, `yieldQty` = portions per batch) → 201 `{ recipe }` with its lines; `is_current` flips from the previous version (old rows stay for historical COGS); each line snapshots the ingredient's cost at creation and its unit must convert to the base unit. Writes a `recipe.created` audit row (summary names item + version) and an `inventory.recipe.created` event. Permission `inventory:recipe:create`; 404 for a foreign item/variant/ingredient; 409 on a duplicate line ingredient or a missing conversion. |
| GET | `/workspace/inventory/recipes/{recipeId}` | One recipe version with its BOM lines (ingredient names joined in); `?version=N` reads that version of the addressed row's scope instead — the history read. Permission `inventory:read`; 404 when the recipe (or that version of its scope) is not in this workspace. |
| PATCH | `/workspace/inventory/recipes/{recipeId}` | Revise the recipe — **inserts the next version** of the addressed row's scope, never mutating the old one → 200 `{ recipe }` with its lines; omitted fields clone the addressed version (`ingredients` omitted clones its lines, `yieldQty` omitted keeps it). Writes a `recipe.updated` audit row and an `inventory.recipe.updated` event keyed on the new version row. Permission `inventory:recipe:update`; same 404/409 semantics as create. |
| PUT | `/workspace/inventory/modifiers/{modifierId}/ingredients` | Replace the modifier's depletion set (`{ links: [{ ingredientId, quantity, unit }] }` — the whole set, an empty list clears it) → 200 `{ links }` with ingredient names; the modifier must belong to the workspace through its group, every ingredient must be in the workspace with a convertible unit, an ingredient appears at most once. Writes one `modifier_ingredient_link.updated` audit row (anchored on the modifier, summary naming it) and one `inventory.modifier_ingredient.updated` event. Permission `inventory:recipe:update` (BOM management); 404 for a foreign modifier/ingredient; 409 on a duplicate ingredient or a missing conversion. |
| GET | `/workspace/inventory/counts` | The active workspace's stock counts, newest first. Permission `inventory:read`. |
| POST | `/workspace/inventory/counts` | Open a stock count → 201 `{ count }` — one open count per workspace at a time (409 while one is open); the count sheet lives on the client until completion. Writes a `stock_count.created` audit row and an `inventory.stock_count.created` event. Permission `inventory:count:create`. |
| POST | `/workspace/inventory/counts/{countId}/complete` | Complete the open count from its counted lines (`{ lines: [{ ingredientId, quantity, unit }] }`) → 200 `{ count }` with per-line `theoretical` (ledger balance at completion), `variance` (counted − theoretical, in base units), and names. Each line appends one `count_adjustment` movement with `source_type = stock_count` — zero-variance lines included (the count is the reconciliation record) — all on one transaction with the status flip, the `stock_count.completed` audit row, one `inventory.stock_count.completed` event, and one `inventory.movement.recorded` per line. Permission `inventory:count:update`; 404 for a foreign count/ingredient; 409 when the count is not open, on a duplicate line ingredient, or on a missing conversion. |
| GET | `/workspace/inventory/par-levels` | The active workspace's par levels with ingredient names. Permission `inventory:read`. |
| PUT | `/workspace/inventory/par-levels` | Replace the par configuration from a full list (`{ levels: [{ ingredientId, parQuantity, reorderThreshold }] }`) → 200 `{ levels }`; rows in the list are upserted, par rows for absent ingredients are deleted — a PUT carries the whole state. `reorder_threshold` drives the `?belowPar=true` stock report; `par_quantity` is the restock target. Writes one `par_level` audit row per created/updated/deleted level, anchored on the ingredient id (no events — config). Permission `inventory:ingredient:update` (ingredient-domain config); 404 when an ingredient is not in this workspace. |

Deliveries POST the envelope to the subscription's url with
`X-RM-Signature: t=<unix ts>,v1=<hex hmac-sha256>` computed over `timestamp.body` with the
subscription secret; consumers verify by recomputing the HMAC over the raw body and rejecting
stale timestamps. Failed deliveries retry on the ~1m / 5m / 30m / 2h backoff ladder and
dead-letter after 5 attempts.

## Testing endpoints

Handlers are tested in-process with `app.request(...)` — no live server, no Supertest. See
`docs/testing.md`.
