import { workspaceDomainPermissions } from "./domainPermissions";

/**
 * Workspace-level roles and the permissions granted to each role.
 *
 * Permissions are namespaced strings (`resource:action` or `resource:sub:action`)
 * so they can be checked individually at the route/service layer.
 * `workspacePermissions` is the source of truth: roles are its keys, kept
 * in sync with the `workspace_roles` pg enum. The workspace-management
 * strings plus the full pre-declared domain catalog (`workspaceDomainPermissions`)
 * are granted to `admin`; `member` exists as a key but currently grants
 * nothing and is tuned per phase as domains land.
 */
const workspaceManagementPermissions = [
  "workspace:read",
  "workspace:update",
  "workspace:delete",
  "workspace:member:read",
  "workspace:member:add",
  "workspace:member:update",
  "workspace:member:remove",
  "workspace:setting:read",
  "workspace:setting:update",
] as const;

const workspacePermissions = {
  admin: [
    ...workspaceManagementPermissions,
    ...workspaceDomainPermissions.catalog,
    ...workspaceDomainPermissions.inventory,
    ...workspaceDomainPermissions.floor,
    ...workspaceDomainPermissions.order,
    ...workspaceDomainPermissions.kitchen,
    ...workspaceDomainPermissions.payment,
    ...workspaceDomainPermissions.staff,
    ...workspaceDomainPermissions.labor,
    ...workspaceDomainPermissions.report,
    ...workspaceDomainPermissions.activity,
    ...workspaceDomainPermissions.event,
    ...workspaceDomainPermissions.webhook,
  ],
  // The every-member grants: the audit/event context (any member of the
  // workspace may read it), the order-taking surface a server at a POS
  // terminal needs — reading the floor/order state, creating orders, adding
  // items, and managing checks — and the KDS surface a line cook needs:
  // reading the ticket queue and bumping/recalling items. Corrections with
  // money impact (void, comp, discount), cancellation, rerouting, and
  // station management stay admin-gated.
  member: [
    ...workspaceDomainPermissions.activity,
    ...workspaceDomainPermissions.event,
    "order:read",
    "order:create",
    "order:edit",
    "order:item:add",
    "order:check:create",
    "order:check:update",
    "kitchen:read",
    "kitchen:ticket:bump",
    "kitchen:ticket:recall",
  ],
} as const;

type WorkspaceRole = keyof typeof workspacePermissions;
type WorkspacePermission = (typeof workspacePermissions)[WorkspaceRole][number];

const workspaceRoles = Object.keys(workspacePermissions) as WorkspaceRole[];

/**
 * Checks whether a workspace role grants the given permission.
 */
function hasPermission(
  role: WorkspaceRole,
  permission: WorkspacePermission,
): boolean {
  const grants = workspacePermissions[role] as readonly string[] | undefined;
  return grants?.includes(permission) ?? false;
}

export type { WorkspaceRole, WorkspacePermission };
export { workspaceRoles, workspacePermissions, hasPermission };
