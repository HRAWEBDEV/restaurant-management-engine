/**
 * Organization-level roles and the permissions granted to each role.
 *
 * Permissions are namespaced strings (`resource:action` or `resource:sub:action`)
 * so they can be checked individually at the route/service layer.
 * `organizationPermissions` is the source of truth: roles are its keys, kept
 * in sync with the `organization_roles` pg enum. `member` exists as a key but
 * currently grants nothing; `admin` grants `organization:user:create` only.
 */
const organizationPermissions = {
  owner: [
    "organization:read",
    "organization:update",
    "organization:delete",
    "organization:member:read",
    "organization:member:invite",
    "organization:member:update",
    "organization:member:remove",
    "organization:invitation:read",
    "organization:invitation:revoke",
    "organization:user:create",
    "workspace:create",
    "workspace:read",
    "workspace:update",
    "workspace:delete",
    "workspace:member:manage",
    "billing:read",
    "billing:manage",
    "order:item:comp",
  ],
  // Organization-level actors keep their implicit reach into workspaces:
  // comp approval is the classic owner/manager decision (docs/plan/
  // 04-orders.md — comps require an organization-level grant), so the
  // order:item:comp string is also granted here for the
  // organizationWorkspace-level check.
  admin: ["organization:user:create", "order:item:comp"],
  member: [],
} as const;

type OrganizationRole = keyof typeof organizationPermissions;
type OrganizationPermission =
  (typeof organizationPermissions)[OrganizationRole][number];

const organizationRoles = Object.keys(
  organizationPermissions,
) as OrganizationRole[];

/**
 * Checks whether an organization role grants the given permission.
 */
function hasPermission(
  role: OrganizationRole,
  permission: OrganizationPermission,
): boolean {
  const grants = organizationPermissions[role] as readonly string[] | undefined;
  return grants?.includes(permission) ?? false;
}

export type { OrganizationRole, OrganizationPermission };
export { organizationRoles, organizationPermissions, hasPermission };
