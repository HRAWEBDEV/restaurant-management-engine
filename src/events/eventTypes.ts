import { z } from "@hono/zod-openapi";

/**
 * Typed registry of domain event types — the `defineActivity` pattern for
 * events (docs/plan/00-foundations.md § 5). Types are dotted lowercase
 * `domain.entity.action` strings that mirror the audit action vocabulary, so
 * audit rows and events stay in lockstep; producers get the literal union,
 * so a typo fails at compile time.
 */
const catalogCategoryEventTypes = [
  "catalog.category.created",
  "catalog.category.updated",
  "catalog.category.archived",
] as const;

const catalogTaxClassEventTypes = [
  "catalog.tax_class.created",
  "catalog.tax_class.updated",
  "catalog.tax_class.deleted",
] as const;

const catalogKitchenStationEventTypes = [
  "catalog.station.created",
  "catalog.station.updated",
  "catalog.station.deleted",
] as const;

const catalogMenuItemEventTypes = [
  "catalog.item.created",
  "catalog.item.updated",
  "catalog.item.archived",
  // The 86 switch: sold_out / restocked are the availability transitions
  // ordering channels subscribe to (scope items 10–11).
  "catalog.item.sold_out",
  "catalog.item.restocked",
] as const;

const catalogItemVariantEventTypes = [
  "catalog.item_variant.created",
  "catalog.item_variant.updated",
  "catalog.item_variant.deleted",
] as const;

// Modifier groups: lifecycle plus the composition verbs — attached /
// detached (item attachments) and nested / unnested (group nesting) are the
// menu-shape changes subscribers refetch through.
const catalogModifierGroupEventTypes = [
  "catalog.modifier_group.created",
  "catalog.modifier_group.updated",
  "catalog.modifier_group.archived",
  "catalog.modifier_group.attached",
  "catalog.modifier_group.detached",
  "catalog.modifier_group.nested",
  "catalog.modifier_group.unnested",
] as const;

const catalogModifierEventTypes = [
  "catalog.modifier.created",
  "catalog.modifier.updated",
  "catalog.modifier.archived",
] as const;

const catalogAvailabilityWindowEventTypes = [
  "catalog.availability_window.created",
  "catalog.availability_window.deleted",
] as const;

// Ingredients: lifecycle plus `deleted` for the unreferenced hard-delete
// path (a referenced ingredient archives instead).
const inventoryIngredientEventTypes = [
  "inventory.ingredient.created",
  "inventory.ingredient.updated",
  "inventory.ingredient.archived",
  "inventory.ingredient.deleted",
] as const;

// The stock ledger is the inventory event feed: one event per recorded
// movement (movements are not activity-logged — too chatty). Projections
// and (in Phase 4) depletion subscribers key off this type.
const inventoryMovementEventTypes = ["inventory.movement.recorded"] as const;

// Recipe versions: POST creates version 1, PATCH bumps a new version row
// (the old row stays for historical COGS).
const inventoryRecipeEventTypes = [
  "inventory.recipe.created",
  "inventory.recipe.updated",
] as const;

// Modifier depletion links are replaced wholesale through the PUT
// endpoint; one event per replacement.
const inventoryModifierIngredientLinkEventTypes = [
  "inventory.modifier_ingredient.updated",
] as const;

const inventorySupplierEventTypes = [
  "inventory.supplier.created",
  "inventory.supplier.updated",
] as const;

// Purchase order lifecycle, one event per transition; receiving emits one
// per receive call (the movements it writes emit their own). The update is
// a draft edit (header fields and/or replaced lines), not a transition.
const inventoryPurchaseOrderEventTypes = [
  "inventory.purchase_order.created",
  "inventory.purchase_order.updated",
  "inventory.purchase_order.sent",
  "inventory.purchase_order.received",
  "inventory.purchase_order.closed",
  "inventory.purchase_order.cancelled",
] as const;

const inventoryStockCountEventTypes = [
  "inventory.stock_count.created",
  "inventory.stock_count.completed",
] as const;

// Floor sections: lifecycle only (deletions are archives; restore is the
// un-archive edge).
const floorSectionEventTypes = [
  "floor.section.created",
  "floor.section.updated",
  "floor.section.archived",
  "floor.section.restored",
] as const;

// Floor tables: lifecycle plus the live-state verbs — seated is the walk-in
// edge ordering flows consume, state_changed covers every other transition
// (the ordered/bill_requested/dirty edges arrive with Phases 4/6), and
// merged/split are the structural changes the grid refetches through.
const floorTableEventTypes = [
  "floor.table.created",
  "floor.table.updated",
  "floor.table.archived",
  "floor.table.restored",
  "floor.table.seated",
  "floor.table.state_changed",
  "floor.table.merged",
  "floor.table.split",
] as const;

// Reservations: lifecycle plus the status transitions; `deleted` covers the
// hard-delete path (reservations are planning records, not history).
const floorReservationEventTypes = [
  "floor.reservation.created",
  "floor.reservation.updated",
  "floor.reservation.confirmed",
  "floor.reservation.seated",
  "floor.reservation.cancelled",
  "floor.reservation.no_show",
  "floor.reservation.deleted",
] as const;

// Orders: lifecycle plus the line-item verbs (`removed` is the pre-fire
// delete; void/comp are the reason-carrying corrections), `course.fired`
// (the event kitchen tickets and inventory depletion consume),
// `discount.applied`, and the check-management verbs.
const orderEventTypes = [
  "order.created",
  "order.updated",
  "order.placed",
  "order.cancelled",
  "order.completed",
  "order.item.added",
  "order.item.edited",
  "order.item.removed",
  "order.item.voided",
  "order.item.comped",
  "order.course.fired",
  "order.discount.applied",
  "order.check.created",
  "order.check.split",
  "order.check.merged",
  "order.check.updated",
] as const;

// Kitchen tickets are the projection of fired order events; `updated`
// covers start/reroute/void-propagation, `ready` the all-items-bumped edge
// a future floor integration consumes, and `served` / `recalled` the
// terminal bump and its window-checked undo.
const kitchenTicketEventTypes = [
  "kitchen.ticket.created",
  "kitchen.ticket.updated",
  "kitchen.ticket.ready",
  "kitchen.ticket.served",
  "kitchen.ticket.recalled",
] as const;

const domainEventTypes = [
  ...catalogCategoryEventTypes,
  ...catalogTaxClassEventTypes,
  ...catalogKitchenStationEventTypes,
  ...catalogMenuItemEventTypes,
  ...catalogItemVariantEventTypes,
  ...catalogModifierGroupEventTypes,
  ...catalogModifierEventTypes,
  ...catalogAvailabilityWindowEventTypes,
  ...inventoryIngredientEventTypes,
  ...inventoryMovementEventTypes,
  ...inventoryRecipeEventTypes,
  ...inventoryModifierIngredientLinkEventTypes,
  ...inventorySupplierEventTypes,
  ...inventoryPurchaseOrderEventTypes,
  ...inventoryStockCountEventTypes,
  ...floorSectionEventTypes,
  ...floorTableEventTypes,
  ...floorReservationEventTypes,
  ...orderEventTypes,
  ...kitchenTicketEventTypes,
] as const;

type DomainEventType = (typeof domainEventTypes)[number];

/** Runtime guard for client input (webhook subscription event type filters). */
function isDomainEventType(type: string): type is DomainEventType {
  return (domainEventTypes as readonly string[]).includes(type);
}

/** Contract validation for client-supplied event type filters. */
const domainEventTypeSchema = z.enum(domainEventTypes);

export type { DomainEventType };
export {
  catalogCategoryEventTypes,
  catalogTaxClassEventTypes,
  catalogKitchenStationEventTypes,
  catalogMenuItemEventTypes,
  catalogItemVariantEventTypes,
  catalogModifierGroupEventTypes,
  catalogModifierEventTypes,
  catalogAvailabilityWindowEventTypes,
  inventoryIngredientEventTypes,
  inventoryMovementEventTypes,
  inventoryRecipeEventTypes,
  inventoryModifierIngredientLinkEventTypes,
  inventorySupplierEventTypes,
  inventoryPurchaseOrderEventTypes,
  inventoryStockCountEventTypes,
  floorSectionEventTypes,
  floorTableEventTypes,
  floorReservationEventTypes,
  orderEventTypes,
  kitchenTicketEventTypes,
  domainEventTypes,
  domainEventTypeSchema,
  isDomainEventType,
};
