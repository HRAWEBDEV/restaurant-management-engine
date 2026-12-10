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

const domainEventTypes = [
  ...catalogCategoryEventTypes,
  ...catalogTaxClassEventTypes,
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
  domainEventTypes,
  domainEventTypeSchema,
  isDomainEventType,
};
