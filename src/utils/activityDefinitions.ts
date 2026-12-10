import type { TaxClass } from "../db/schemas/taxClasses";
import type { CatalogCategory } from "../db/schemas/catalogCategories";
import type { KitchenStation } from "../db/schemas/kitchenStations";
import type { MenuItem } from "../db/schemas/menuItems";
import type { ItemVariant } from "../db/schemas/itemVariants";
import type { ModifierGroup } from "../db/schemas/modifierGroups";
import type { Modifier } from "../db/schemas/modifiers";
import type { AvailabilityWindow } from "../db/schemas/availabilityWindows";
import type { WebhookSubscription } from "../db/schemas/webhookSubscriptions";
import type { OrganizationInvitation } from "../db/schemas/organizationInvitations";
import type { OrganizationMember } from "../db/schemas/organizationMembers";
import type { Organization } from "../db/schemas/organizations";
import type { WorkspaceMember } from "../db/schemas/workspaceMembers";
import type { Workspace } from "../db/schemas/workspaces";
import { defineActivity } from "./activityLoggerHelpers";

/**
 * Audit definition for organizations. Actions are the legal verbs recorded on
 * activity rows; `diff` is the field allowlist captured in `changes`; the
 * summary is rendered once at write time and never regenerated.
 */
const organizationActivity = defineActivity<Organization>()({
  entityType: "organization",
  actions: ["created", "updated", "deleted"],
  diff: ["name", "slug", "logo", "description"],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} organization${name ? ` "${name}"` : ""}`;
  },
});

/**
 * Audit definition for workspaces. Actions are the legal verbs recorded on
 * activity rows; `diff` is the field allowlist captured in `changes`; the
 * summary is rendered once at write time and never regenerated. Money-time
 * settings changes (currency, timezone, business-day boundary) are part of
 * the diff so the feed shows exactly what moved.
 */
const workspaceActivity = defineActivity<Workspace>()({
  entityType: "workspace",
  actions: ["created", "updated", "deleted"],
  diff: ["name", "slug", "description", "currency", "timezone", "businessDayBoundary"],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} workspace${name ? ` "${name}"` : ""}`;
  },
});

/**
 * Audit definition for organization invitations. The summary names the invitee
 * address so a feed stays readable after the invitation is deleted; `diff`
 * captures status transitions and the expiry window.
 */
const organizationInvitationActivity = defineActivity<OrganizationInvitation>()({
  entityType: "organization_invitation",
  actions: ["created", "accepted", "declined", "updated", "revoked"],
  diff: ["invitedUserEmail", "status", "expiresAt"],
  summarize: ({ action, actor, before, after }) => {
    const email = after?.invitedUserEmail ?? before?.invitedUserEmail;

    return `${actor} ${action} invitation${email ? ` for "${email}"` : ""}`;
  },
});

/**
 * Audit definition for organization memberships. The summary names the role so
 * a feed stays readable; `diff` captures role transitions.
 */
const organizationMemberActivity = defineActivity<OrganizationMember>()({
  entityType: "organization_member",
  actions: ["created", "updated", "deleted"],
  diff: ["role"],
  summarize: ({ action, actor, before, after }) => {
    const role = after?.role ?? before?.role;

    return `${actor} ${action} membership${role ? ` as "${role}"` : ""}`;
  },
});

/**
 * Audit definition for workspace memberships. The summary names the role so
 * a feed stays readable; `diff` captures role transitions. `left` marks a
 * self-initiated departure, summarized differently from an admin removal.
 */
const workspaceMemberActivity = defineActivity<WorkspaceMember>()({
  entityType: "workspace_member",
  actions: ["created", "updated", "deleted", "left"],
  diff: ["role"],
  summarize: ({ action, actor, before, after }) => {
    const role = after?.role ?? before?.role;

    if (action === "left") {
      return `${actor} left the workspace${role ? ` (was "${role}")` : ""}`;
    }

    return `${actor} ${action} workspace membership${role ? ` as "${role}"` : ""}`;
  },
});

type WorkspaceActivityAction = (typeof workspaceActivity)["actions"][number];

type OrganizationActivityAction =
  (typeof organizationActivity)["actions"][number];

type OrganizationInvitationActivityAction =
  (typeof organizationInvitationActivity)["actions"][number];

type OrganizationMemberActivityAction =
  (typeof organizationMemberActivity)["actions"][number];

type WorkspaceMemberActivityAction =
  (typeof workspaceMemberActivity)["actions"][number];

/**
 * Audit definition for catalog categories. `position` is part of the diff
 * allowlist so reorder moves are captured; deletions are archives
 * (`is_active = false`), hence the `archived` verb instead of `deleted`.
 */
const catalogCategoryActivity = defineActivity<CatalogCategory>()({
  entityType: "catalog_category",
  actions: ["created", "updated", "archived"],
  diff: ["name", "description", "isActive", "position"],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} category${name ? ` "${name}"` : ""}`;
  },
});

type CatalogCategoryActivityAction =
  (typeof catalogCategoryActivity)["actions"][number];

/**
 * Audit definition for tax classes. Tax classes are hard-deleted (they carry
 * no archive flag), so the verb is `deleted`; the promoted default after a
 * default's deletion lands as an `updated` row on the promoted class.
 */
const taxClassActivity = defineActivity<TaxClass>()({
  entityType: "tax_class",
  actions: ["created", "updated", "deleted"],
  diff: ["name", "rate", "isDefault"],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} tax class${name ? ` "${name}"` : ""}`;
  },
});

type TaxClassActivityAction = (typeof taxClassActivity)["actions"][number];

/**
 * Audit definition for kitchen stations. Stations are hard-deleted (menu
 * items lose their routing via the set-null FK), hence the `deleted` verb.
 */
const kitchenStationActivity = defineActivity<KitchenStation>()({
  entityType: "kitchen_station",
  actions: ["created", "updated", "deleted"],
  diff: ["name"],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} kitchen station${name ? ` "${name}"` : ""}`;
  },
});

type KitchenStationActivityAction =
  (typeof kitchenStationActivity)["actions"][number];

/**
 * Audit definition for menu items. Deletions are archives
 * (`is_active = false`), hence the `archived` verb; the 86 (sold out)
 * switch records as `sold_out` / `restocked` so the feed and events show
 * the availability transitions orders care about.
 */
const menuItemActivity = defineActivity<MenuItem>()({
  entityType: "menu_item",
  actions: ["created", "updated", "archived", "sold_out", "restocked"],
  diff: [
    "name",
    "description",
    "image",
    "basePrice",
    "categoryId",
    "taxClassId",
    "stationId",
    "isActive",
    "isSoldOut",
    "soldOutUntil",
  ],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} menu item${name ? ` "${name}"` : ""}`;
  },
});

type MenuItemActivityAction = (typeof menuItemActivity)["actions"][number];

/**
 * Audit definition for item variants. Variants are hard-deleted (they carry
 * no archive flag), so the verb is `deleted`; default-flag transitions
 * (swapping which variant is default, reassigning after deleting the
 * default) land as `updated` rows on the affected variants.
 */
const itemVariantActivity = defineActivity<ItemVariant>()({
  entityType: "item_variant",
  actions: ["created", "updated", "deleted"],
  diff: ["name", "priceDelta", "isDefault"],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} variant${name ? ` "${name}"` : ""}`;
  },
});

type ItemVariantActivityAction =
  (typeof itemVariantActivity)["actions"][number];

/**
 * Audit definition for modifier groups. Deletions are archives
 * (`is_active = false`), hence the `archived` verb; the relation verbs
 * record composition changes — `attached` / `detached` (item attachments)
 * and `nested` / `unnested` (group nesting) — with the group as the entity
 * and the other side named in the summary (caller-supplied, since it lives
 * outside the group row).
 */
const modifierGroupActivity = defineActivity<ModifierGroup>()({
  entityType: "modifier_group",
  actions: [
    "created",
    "updated",
    "archived",
    "attached",
    "detached",
    "nested",
    "unnested",
  ],
  diff: ["name", "minSelects", "maxSelects", "isActive"],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} modifier group${name ? ` "${name}"` : ""}`;
  },
});

type ModifierGroupActivityAction =
  (typeof modifierGroupActivity)["actions"][number];

/**
 * Audit definition for modifiers — the options inside a group. Deletions
 * are archives (`is_active = false`), matching the group they belong to.
 */
const modifierActivity = defineActivity<Modifier>()({
  entityType: "modifier",
  actions: ["created", "updated", "archived"],
  diff: ["name", "priceDelta", "isActive"],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} modifier${name ? ` "${name}"` : ""}`;
  },
});

type ModifierActivityAction = (typeof modifierActivity)["actions"][number];

/**
 * Audit definition for availability windows. Windows are hard-deleted (they
 * are scheduling config, not order-referenced state); the summary names the
 * parent item, supplied by the caller since it lives outside the window row.
 */
const availabilityWindowActivity = defineActivity<AvailabilityWindow>()({
  entityType: "availability_window",
  actions: ["created", "deleted"],
  diff: [
    "daysOfWeek",
    "startTime",
    "endTime",
    "effectiveFrom",
    "effectiveUntil",
  ],
  summarize: ({ action, actor }) => {
    return `${actor} ${action} availability window`;
  },
});

type AvailabilityWindowActivityAction =
  (typeof availabilityWindowActivity)["actions"][number];

/**
 * Audit definition for webhook subscriptions. The summary names the target
 * host so a feed stays readable; the signing secret is never part of the
 * diff — its ciphertext changes on every rotation and carries no readable
 * meaning.
 */
const webhookSubscriptionActivity = defineActivity<WebhookSubscription>()({
  entityType: "webhook_subscription",
  actions: ["created", "updated", "deleted"],
  diff: ["url", "eventTypes", "isActive"],
  summarize: ({ action, actor, before, after }) => {
    const url = after?.url ?? before?.url;
    let target = "";
    if (url) {
      try {
        target = ` "${new URL(url).hostname}"`;
      } catch {
        target = "";
      }
    }

    return `${actor} ${action} webhook subscription${target}`;
  },
});

type WebhookSubscriptionActivityAction =
  (typeof webhookSubscriptionActivity)["actions"][number];

export type {
  WorkspaceActivityAction,
  OrganizationActivityAction,
  OrganizationInvitationActivityAction,
  OrganizationMemberActivityAction,
  WorkspaceMemberActivityAction,
  CatalogCategoryActivityAction,
  TaxClassActivityAction,
  KitchenStationActivityAction,
  MenuItemActivityAction,
  ItemVariantActivityAction,
  ModifierGroupActivityAction,
  ModifierActivityAction,
  AvailabilityWindowActivityAction,
  WebhookSubscriptionActivityAction,
};
export {
  workspaceActivity,
  organizationActivity,
  organizationInvitationActivity,
  organizationMemberActivity,
  workspaceMemberActivity,
  catalogCategoryActivity,
  taxClassActivity,
  kitchenStationActivity,
  menuItemActivity,
  itemVariantActivity,
  modifierGroupActivity,
  modifierActivity,
  availabilityWindowActivity,
  webhookSubscriptionActivity,
};
