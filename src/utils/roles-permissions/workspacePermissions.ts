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
  // Read-only grants every workspace member holds; mutations stay admin-only.
  member: [
    ...workspaceDomainPermissions.activity,
    ...workspaceDomainPermissions.event,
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
