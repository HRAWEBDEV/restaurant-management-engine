import type { TaxClass } from "../db/schemas/taxClasses";
import type { CatalogCategory } from "../db/schemas/catalogCategories";
import type { KitchenStation } from "../db/schemas/kitchenStations";
import type { MenuItem } from "../db/schemas/menuItems";
import type { ItemVariant } from "../db/schemas/itemVariants";
import type { ModifierGroup } from "../db/schemas/modifierGroups";
import type { Modifier } from "../db/schemas/modifiers";
import type { AvailabilityWindow } from "../db/schemas/availabilityWindows";
import type { WebhookSubscription } from "../db/schemas/webhookSubscriptions";
import type { Ingredient } from "../db/schemas/ingredients";
import type { UnitConversion } from "../db/schemas/unitConversions";
import type { Recipe } from "../db/schemas/recipes";
import type { ModifierIngredientLink } from "../db/schemas/modifierIngredientLinks";
import type { Supplier } from "../db/schemas/suppliers";
import type { PurchaseOrder } from "../db/schemas/purchaseOrders";
import type { StockCount } from "../db/schemas/stockCounts";
import type { ParLevel } from "../db/schemas/parLevels";
import type { Section } from "../db/schemas/sections";
import type { Table } from "../db/schemas/tables";
import type { Reservation } from "../db/schemas/reservations";
import type { Order } from "../db/schemas/orders";
import type { OrderLineItem } from "../db/schemas/orderLineItems";
import type { Check } from "../db/schemas/checks";
import type { OrderDiscount } from "../db/schemas/orderDiscounts";
import type { KitchenTicket } from "../db/schemas/kitchenTickets";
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

/**
 * Audit definition for ingredients. Deletions archive when the ingredient
 * is referenced by ledger-adjacent rows (movements first, then any
 * recipe/PO/count line FK), hence both `archived` and the unreferenced
 * `deleted` verb. `baseUnit` is part of the diff because changing it
 * reinterprets the whole ledger — the service refuses while movements
 * exist.
 */
const ingredientActivity = defineActivity<Ingredient>()({
  entityType: "ingredient",
  actions: ["created", "updated", "archived", "deleted"],
  diff: ["name", "baseUnit", "costPerBaseUnit", "supplierId", "isActive"],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} ingredient${name ? ` "${name}"` : ""}`;
  },
});

type IngredientActivityAction = (typeof ingredientActivity)["actions"][number];

/**
 * Audit definition for unit conversions — the workspace's explicit unit
 * math. Rows are delete-and-recreate config (no update route), hence only
 * `created` / `deleted`.
 */
const unitConversionActivity = defineActivity<UnitConversion>()({
  entityType: "unit_conversion",
  actions: ["created", "deleted"],
  diff: ["fromUnit", "toUnit", "factor"],
  summarize: ({ action, actor, before, after }) => {
    const from = after?.fromUnit ?? before?.fromUnit;
    const to = after?.toUnit ?? before?.toUnit;

    return `${actor} ${action} unit conversion${from && to ? ` "${from} to ${to}"` : ""}`;
  },
});

type UnitConversionActivityAction =
  (typeof unitConversionActivity)["actions"][number];

/**
 * Audit definition for recipe versions. Every version row records as
 * `created` (POST) or `updated` (PATCH — which inserts the next version);
 * the summary is caller-supplied because the item name and line count
 * live outside the recipe row.
 */
const recipeActivity = defineActivity<Recipe>()({
  entityType: "recipe",
  actions: ["created", "updated"],
  diff: ["variantId", "version", "yieldQty", "isCurrent"],
  summarize: ({ action, actor }) => {
    return `${actor} ${action} recipe version`;
  },
});

type RecipeActivityAction = (typeof recipeActivity)["actions"][number];

/**
 * Audit definition for modifier depletion links. The set is replaced
 * wholesale through the PUT endpoint, so the single legal verb is
 * `updated`, recorded against the modifier with a caller-supplied summary
 * (the link rows are recreated on every replace, so the modifier id is the
 * stable anchor).
 */
const modifierIngredientLinkActivity =
  defineActivity<ModifierIngredientLink>()({
    entityType: "modifier_ingredient_link",
    actions: ["updated"],
    diff: ["quantity", "unit"],
    summarize: ({ action, actor }) => {
      return `${actor} ${action} modifier depletion links`;
    },
  });

type ModifierIngredientLinkActivityAction =
  (typeof modifierIngredientLinkActivity)["actions"][number];

/**
 * Audit definition for suppliers. Suppliers are never hard-deleted through
 * the api (PATCH flips `is_active`); purchase orders keep referencing them.
 */
const supplierActivity = defineActivity<Supplier>()({
  entityType: "supplier",
  actions: ["created", "updated"],
  diff: ["name", "email", "phone", "notes", "isActive"],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} supplier${name ? ` "${name}"` : ""}`;
  },
});

type SupplierActivityAction = (typeof supplierActivity)["actions"][number];

/**
 * Audit definition for purchase orders. The actions are the lifecycle
 * transitions plus the draft edit (`updated`; status is in the diff too,
 * so the feed shows both the verb and the exact state change).
 */
const purchaseOrderActivity = defineActivity<PurchaseOrder>()({
  entityType: "purchase_order",
  actions: ["created", "updated", "sent", "received", "closed", "cancelled"],
  diff: ["supplierId", "status", "expectedAt", "reference"],
  summarize: ({ action, actor }) => {
    return `${actor} ${action} purchase order`;
  },
});

type PurchaseOrderActivityAction =
  (typeof purchaseOrderActivity)["actions"][number];

/**
 * Audit definition for stock counts. `completed` carries the caller's
 * summary with the line and variance totals; the count lines and the
 * adjustment movements they produce are the details behind the verb.
 */
const stockCountActivity = defineActivity<StockCount>()({
  entityType: "stock_count",
  actions: ["created", "completed"],
  diff: ["status", "completedAt"],
  summarize: ({ action, actor }) => {
    return `${actor} ${action} stock count`;
  },
});

type StockCountActivityAction =
  (typeof stockCountActivity)["actions"][number];

/**
 * Audit definition for par levels. Recorded against the ingredient id (the
 * stable anchor — the row id changes on upsert); `deleted` fires when a
 * full-replace PUT drops an ingredient's par row.
 */
const parLevelActivity = defineActivity<ParLevel>()({
  entityType: "par_level",
  actions: ["created", "updated", "deleted"],
  diff: ["parQuantity", "reorderThreshold"],
  summarize: ({ action, actor }) => {
    return `${actor} ${action} par level`;
  },
});

type ParLevelActivityAction = (typeof parLevelActivity)["actions"][number];

/**
 * Audit definition for floor sections. Deletions are archives
 * (`is_active = false`), hence the `archived` verb with `restored` as the
 * un-archive edge; `position` is in the diff so reorder moves are captured.
 */
const sectionActivity = defineActivity<Section>()({
  entityType: "floor_section",
  actions: ["created", "updated", "archived", "restored"],
  diff: ["name", "position", "isActive"],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} section${name ? ` "${name}"` : ""}`;
  },
});

type SectionActivityAction = (typeof sectionActivity)["actions"][number];

/**
 * Audit definition for floor tables. Deletions are archives
 * (`is_active = false`) with `restored` as the un-archive edge; the
 * state-machine verbs `seated` and `state_changed` record live-state moves
 * (the full transition trail lives in `table_state_history`), and
 * `merged` / `split` record the structural changes — the other side of each
 * lives outside the row, so those summaries are caller-supplied.
 */
const tableActivity = defineActivity<Table>()({
  entityType: "floor_table",
  actions: [
    "created",
    "updated",
    "archived",
    "restored",
    "seated",
    "state_changed",
    "merged",
    "split",
  ],
  diff: [
    "name",
    "seatCount",
    "sectionId",
    "posX",
    "posY",
    "state",
    "mergedIntoId",
    "isActive",
  ],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} table${name ? ` "${name}"` : ""}`;
  },
});

type TableActivityAction = (typeof tableActivity)["actions"][number];

/**
 * Audit definition for reservations. The actions are the lifecycle
 * transitions themselves (status is in the diff too, so the feed shows both
 * the verb and the exact state change); the assigned table is caller-named
 * in the seated summary since it lives outside the reservation row.
 */
const reservationActivity = defineActivity<Reservation>()({
  entityType: "reservation",
  actions: [
    "created",
    "updated",
    "confirmed",
    "seated",
    "cancelled",
    "no_show",
    "deleted",
  ],
  diff: [
    "guestName",
    "guestPhone",
    "partySize",
    "scheduledFor",
    "status",
    "tableId",
    "notes",
  ],
  summarize: ({ action, actor, before, after }) => {
    const guest = after?.guestName ?? before?.guestName;

    return `${actor} ${action} reservation${guest ? ` for "${guest}"` : ""}`;
  },
});

type ReservationActivityAction =
  (typeof reservationActivity)["actions"][number];

/**
 * Audit definition for orders. The lifecycle verbs are the actions
 * themselves (status and the settled total live in the diff, so the feed
 * shows the money move with the verb); line-item churn is deliberately
 * absent — the event stream carries it, and corrections record against the
 * line item instead.
 */
const orderActivity = defineActivity<Order>()({
  entityType: "order",
  actions: ["created", "updated", "placed", "cancelled", "completed"],
  diff: ["status", "total", "type", "tableId", "customerName", "customerPhone", "notes"],
  summarize: ({ action, actor, before, after }) => {
    const orderNumber = after?.orderNumber ?? before?.orderNumber;

    return `${actor} ${action} order${orderNumber ? ` #${orderNumber}` : ""}`;
  },
});

type OrderActivityAction = (typeof orderActivity)["actions"][number];

/**
 * Audit definition for order line items. Only the money-relevant
 * corrections record here — voids and comps (with their reasons in the
 * diff) and the pre-fire removal; adds/edits are event-stream material.
 */
const orderLineItemActivity = defineActivity<OrderLineItem>()({
  entityType: "order_line_item",
  actions: ["removed", "voided", "comped"],
  diff: ["status", "quantity", "voidedReason", "compedReason"],
  summarize: ({ action, actor, before, after }) => {
    const itemName = after?.itemName ?? before?.itemName;

    return `${actor} ${action} order line item${itemName ? ` "${itemName}"` : ""}`;
  },
});

type OrderLineItemActivityAction =
  (typeof orderLineItemActivity)["actions"][number];

/**
 * Audit definition for checks. `created` covers new checks (including
 * splits), `updated` covers renames and the merge fold (the losing check
 * voids), `voided` the abandoned-check path.
 */
const checkActivity = defineActivity<Check>()({
  entityType: "check",
  actions: ["created", "updated", "voided"],
  diff: ["name", "status"],
  summarize: ({ action, actor, before, after }) => {
    const name = after?.name ?? before?.name;

    return `${actor} ${action} check${name ? ` "${name}"` : ""}`;
  },
});

type CheckActivityAction = (typeof checkActivity)["actions"][number];

/**
 * Audit definition for order discounts. The single legal verb is `created`
 * — discounts are append-only pricing history (no update, no delete);
 * approver and reason are in the summary/diff.
 */
const orderDiscountActivity = defineActivity<OrderDiscount>()({
  entityType: "order_discount",
  actions: ["created"],
  diff: ["type", "value", "reason"],
  summarize: ({ action, actor, before, after }) => {
    const type = after?.type ?? before?.type;
    const value = after?.value ?? before?.value;

    return `${actor} ${action} ${type ?? ""} discount${value !== undefined ? ` (${value})` : ""}`;
  },
});

type OrderDiscountActivityAction =
  (typeof orderDiscountActivity)["actions"][number];

/**
 * Audit definition for kitchen tickets. Ticket creation is event-driven
 * (the fired-course subscriber — its rows are written with `source:
 * "event"` and no signed-in actor); the actions are the lifecycle verbs.
 * Item churn (starts, bumps, reroutes, void propagation) rides the event
 * stream and the append-only `ticket_item_transitions`, not this row.
 */
const kitchenTicketActivity = defineActivity<KitchenTicket>()({
  entityType: "kitchen_ticket",
  actions: ["created", "updated", "ready", "served", "recalled"],
  diff: ["state", "stationId"],
  summarize: ({ action, actor, before, after }) => {
    const state = after?.state ?? before?.state;

    return `${actor} ${action} kitchen ticket${state ? ` (${state})` : ""}`;
  },
});

type KitchenTicketActivityAction =
  (typeof kitchenTicketActivity)["actions"][number];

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
  IngredientActivityAction,
  UnitConversionActivityAction,
  RecipeActivityAction,
  ModifierIngredientLinkActivityAction,
  SupplierActivityAction,
  PurchaseOrderActivityAction,
  StockCountActivityAction,
  ParLevelActivityAction,
  SectionActivityAction,
  TableActivityAction,
  ReservationActivityAction,
  OrderActivityAction,
  OrderLineItemActivityAction,
  CheckActivityAction,
  OrderDiscountActivityAction,
  KitchenTicketActivityAction,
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
  ingredientActivity,
  unitConversionActivity,
  recipeActivity,
  modifierIngredientLinkActivity,
  supplierActivity,
  purchaseOrderActivity,
  stockCountActivity,
  parLevelActivity,
  sectionActivity,
  tableActivity,
  reservationActivity,
  orderActivity,
  orderLineItemActivity,
  checkActivity,
  orderDiscountActivity,
  kitchenTicketActivity,
};
