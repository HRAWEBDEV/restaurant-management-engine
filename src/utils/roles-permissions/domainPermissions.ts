/**
 * Pre-declared permission vocabulary for the operational domains
 * (docs/plan/00-foundations.md § 3). Every domain declares its strings up
 * front — named `resource:action` / `resource:sub:action` — so later phases
 * consume the catalog instead of inventing ad-hoc strings. Grants live in
 * `workspacePermissions` (all domain strings are granted to the workspace
 * `admin` role today; `member` grants are tuned per phase as domains land).
 *
 * `:create` / `:update` / `:delete` variants are declared only where the
 * resource supports them: append-only ledgers (adjustments) and one-shot
 * actions (waste, merge/split, tips) get the single action they need, and
 * the floor's un-archive verbs (`floor:section:restore`,
 * `floor:table:restore`) ride the same pattern.
 */
const catalogPermissions = [
  "catalog:read",
  "catalog:category:create",
  "catalog:category:update",
  "catalog:category:delete",
  "catalog:item:create",
  "catalog:item:update",
  "catalog:item:delete",
  "catalog:modifier:create",
  "catalog:modifier:update",
  "catalog:modifier:delete",
  "catalog:tax:create",
  "catalog:tax:update",
  "catalog:tax:delete",
  "catalog:availability:create",
  "catalog:availability:update",
  "catalog:availability:delete",
  "catalog:price:update",
  "catalog:station:create",
  "catalog:station:update",
  "catalog:station:delete",
] as const;

const inventoryPermissions = [
  "inventory:read",
  "inventory:ingredient:create",
  "inventory:ingredient:update",
  "inventory:ingredient:delete",
  "inventory:recipe:create",
  "inventory:recipe:update",
  "inventory:recipe:delete",
  "inventory:supplier:create",
  "inventory:supplier:update",
  "inventory:supplier:delete",
  "inventory:purchase:create",
  "inventory:purchase:update",
  "inventory:purchase:delete",
  "inventory:count:create",
  "inventory:count:update",
  "inventory:waste:record",
  "inventory:adjust:create",
] as const;

const floorPermissions = [
  "floor:read",
  "floor:section:create",
  "floor:section:update",
  "floor:section:delete",
  "floor:section:restore",
  "floor:table:create",
  "floor:table:update",
  "floor:table:delete",
  "floor:table:restore",
  "floor:table:merge",
  "floor:table:split",
  "floor:reservation:create",
  "floor:reservation:update",
  "floor:reservation:delete",
] as const;

const orderPermissions = [
  "order:read",
  "order:create",
  "order:edit",
  "order:cancel",
  "order:item:add",
  "order:item:void",
  "order:item:comp",
  "order:discount:apply",
  "order:check:create",
  "order:check:update",
  "order:check:delete",
] as const;

const kitchenPermissions = [
  "kitchen:read",
  "kitchen:ticket:bump",
  "kitchen:ticket:recall",
  "kitchen:ticket:reroute",
  "kitchen:station:create",
  "kitchen:station:update",
  "kitchen:station:delete",
] as const;

const paymentPermissions = [
  "payment:read",
  "payment:capture",
  "payment:refund",
  "payment:void",
  "payment:drawer:open",
  "payment:drawer:close",
  "payment:drawer:count",
  "payment:eod:close",
] as const;

const staffPermissions = [
  "staff:read",
  "staff:manage",
] as const;

const laborPermissions = [
  "labor:clock",
  "labor:schedule:create",
  "labor:schedule:update",
  "labor:schedule:delete",
  "labor:tips:manage",
] as const;

const reportPermissions = ["report:read"] as const;

/**
 * Activity feed reads are granted to every workspace role: the feed is the
 * audit context for workspace-scoped events (an event says what changed, the
 * feed answers who changed it), so any member of the workspace can read it.
 */
const activityPermissions = ["activity:read"] as const;

/**
 * Event stream reads are granted to every workspace role, mirroring
 * activity:read — the SSE channel is the live counterpart of the activity
 * feed, so any member of the workspace can subscribe.
 */
const eventPermissions = ["event:read"] as const;

/**
 * Webhook subscription management is admin-granted only: subscriptions carry
 * delivery secrets, so creating, changing, or removing them is not a plain
 * member capability.
 */
const webhookPermissions = ["webhook:manage"] as const;

/**
 * The domain catalog grouped by permission namespace, keyed so the group name
 * and the permission prefix always agree (tested in __tests__/permissions).
 */
const workspaceDomainPermissions = {
  catalog: catalogPermissions,
  inventory: inventoryPermissions,
  floor: floorPermissions,
  order: orderPermissions,
  kitchen: kitchenPermissions,
  payment: paymentPermissions,
  staff: staffPermissions,
  labor: laborPermissions,
  report: reportPermissions,
  activity: activityPermissions,
  event: eventPermissions,
  webhook: webhookPermissions,
} as const;

type WorkspaceDomain = keyof typeof workspaceDomainPermissions;

export { workspaceDomainPermissions };
export type { WorkspaceDomain };
