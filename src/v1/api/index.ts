import { swaggerUI } from "@hono/swagger-ui";
import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { authMiddleware } from "../../middlewares/authMiddleware";
import { organizationMemberMiddleware } from "../../middlewares/organizationMemberMiddleware";
import { workspaceRoleMiddleware } from "../../middlewares/workspaceRoleMiddleware";
import { ConflictError } from "../../utils/ConflictError";
import { ForbiddenError } from "../../utils/ForbiddenError";
import { InternalError } from "../../utils/InternalError";
import { NotFoundError } from "../../utils/NotFoundError";
import { authRoutes } from "./routes/auth";
import { logger } from "../../utils/logger";
import {
  invitationsRoutes,
  organizationInvitationsRoutes,
} from "./routes/invitations";
import { organizationUsersRoutes } from "./routes/organizationUsers";
import { permissionsRoutes } from "./routes/permissions";
import { activityRoutes } from "./routes/activity";
import { eventsRoutes } from "./routes/events";
import { webhooksRoutes } from "./routes/webhooks";
import { catalogCategoriesRoutes } from "./routes/catalogCategories";
import { taxClassesRoutes } from "./routes/taxClasses";
import { kitchenStationsRoutes } from "./routes/kitchenStations";
import { menuItemsRoutes } from "./routes/menuItems";
import { itemVariantsRoutes } from "./routes/itemVariants";
import { modifierGroupsRoutes } from "./routes/modifierGroups";
import { itemModifierGroupsRoutes } from "./routes/itemModifierGroups";
import { availabilityRoutes } from "./routes/availability";
import { menuRoutes } from "./routes/menu";
import { ordersPublicRoutes } from "./routes/ordersPublic";
import { ordersRoutes } from "./routes/orders";
import { kitchenRoutes } from "./routes/kitchen";
import { inventoryIngredientsRoutes } from "./routes/inventoryIngredients";
import { inventoryUnitConversionsRoutes } from "./routes/inventoryUnitConversions";
import { inventoryStockRoutes } from "./routes/inventoryStock";
import { inventorySuppliersRoutes } from "./routes/inventorySuppliers";
import { inventoryPurchaseOrdersRoutes } from "./routes/inventoryPurchaseOrders";
import { inventoryRecipesRoutes } from "./routes/inventoryRecipes";
import { inventoryModifierLinksRoutes } from "./routes/inventoryModifierLinks";
import { inventoryCountsRoutes } from "./routes/inventoryCounts";
import { inventoryParLevelsRoutes } from "./routes/inventoryParLevels";
import { floorSectionsRoutes } from "./routes/floorSections";
import { floorTablesRoutes } from "./routes/floorTables";
import { floorReservationsRoutes } from "./routes/floorReservations";
import { organizationsRoutes } from "./routes/organizations";
import { usersRoutes } from "./routes/users";
import { workspacesRoutes } from "./routes/workspaces";

const checkHealth = createRoute({
  operationId: "checkHealth",
  method: "get",
  description: "check if api is running",
  path: "/health",
  tags: ["health"],
  responses: {
    200: {
      description: "application is running",
    },
  },
});

/**
 * Mount zones, enforced by position (review new mounts against this):
 *
 * 1. PUBLIC (before `use(authMiddleware)`) — no session required: health,
 *    OpenAPI doc/UI, auth routes.
 * 2. SESSION-SCOPED + ORGANIZATION-SCOPED (between `use(authMiddleware)` and
 *    `use(organizationMemberMiddleware)`) — signed in; routes that only need
 *    the caller (permission catalog, organizations, users, workspaces,
 *    invitation inbox) mount right after the auth guard; routes that address
 *    an organization through the x-organization-id header alone (invitation
 *    management, direct user creation) mount after
 *    `use(organizationMemberMiddleware)`.
 * 3. WORKSPACE-SCOPED (after both `use(organizationMemberMiddleware)` and
 *    `use(workspaceRoleMiddleware)`) — every operational domain route; the
 *    workspace comes from the x-workspace-id header and handlers read the
 *    tenant via requireWorkspaceContext.
 *
 * organizationMemberMiddleware MUST stay above workspaceRoleMiddleware, which
 * reads the organization membership it puts on the context.
 */
const apiV1Routes = new OpenAPIHono().basePath("/api/v1");
apiV1Routes.openapi(checkHealth, (c) => {
  return c.json({
    message: "version one is running",
  });
});
// doc — the tenant headers are exposed as apiKey security schemes so the
// Swagger UI Authorize dialog collects them once and attaches them to every
// request (they are simply ignored by routes that do not read them).
apiV1Routes.openAPIRegistry.registerComponent("securitySchemes", "organizationHeader", {
  type: "apiKey",
  in: "header",
  name: "x-organization-id",
  description: "Active organization id — resolved to the caller's membership row.",
});
apiV1Routes.openAPIRegistry.registerComponent("securitySchemes", "workspaceHeader", {
  type: "apiKey",
  in: "header",
  name: "x-workspace-id",
  description: "Active workspace id — resolved to the caller's workspace role.",
});
apiV1Routes.doc("/doc", {
  openapi: "3.0.0",
  info: {
    title: "Restaurant Management Engine",
    version: "1.0.0",
    description: "Version 1 API",
  },
  security: [{ organizationHeader: [] }, { workspaceHeader: [] }],
});
apiV1Routes.get(
  "/doc/ui",
  swaggerUI({
    url: "/api/v1/doc",
    persistAuthorization: true,
    filter: true,
  }),
);

apiV1Routes.route("/", authRoutes);

// The guest-facing public order status read (Phase 4): mounted before the
// auth guard on purpose — the order's uuid token is the credential, so no
// session or tenant headers are needed.
apiV1Routes.route("/", ordersPublicRoutes);

// every route registered after this line requires a signed in user
apiV1Routes.use(authMiddleware);

// zone 2 starts: session-scoped mounts, no tenant headers needed
apiV1Routes.route("/", permissionsRoutes);
apiV1Routes.route("/", organizationsRoutes);
apiV1Routes.route("/", usersRoutes);
apiV1Routes.route("/", workspacesRoutes);
// the invitee inbox is session-scoped (an invitee is not a member yet), so it
// mounts before the tenant middlewares
apiV1Routes.route("/", invitationsRoutes);

// tenant context middlewares, applied from here on — every route registered
// after these lines requires the x-organization-id / x-workspace-id headers.
// organizationMemberMiddleware MUST stay above workspaceRoleMiddleware,
// which reads the organization membership it puts on the context.
apiV1Routes.use(organizationMemberMiddleware);

// organization-scoped invitations and direct user creation: the tenant header
// scopes every route and permission middleware enforces the grants; no
// workspace role is needed, so they mount between the two tenant middlewares.
apiV1Routes.route("/", organizationInvitationsRoutes);
apiV1Routes.route("/", organizationUsersRoutes);

// zone 3 starts: workspace-scoped mounts, both tenant middlewares guard
apiV1Routes.use(workspaceRoleMiddleware);

// workspace-scoped catalog routes: the workspace is addressed only by the
// x-workspace-id header (no path param, so the header is the single source of
// truth) and requireLevelPermissions enforces the catalog grants.
apiV1Routes.route("/", catalogCategoriesRoutes);
apiV1Routes.route("/", taxClassesRoutes);
apiV1Routes.route("/", kitchenStationsRoutes);
apiV1Routes.route("/", menuItemsRoutes);
apiV1Routes.route("/", itemVariantsRoutes);
apiV1Routes.route("/", modifierGroupsRoutes);
apiV1Routes.route("/", itemModifierGroupsRoutes);
apiV1Routes.route("/", availabilityRoutes);
apiV1Routes.route("/", menuRoutes);

// workspace-scoped inventory routes (Phase 2 — recipes & inventory): same
// mount pattern as the catalog routes; the workspace is addressed only by
// the x-workspace-id header and requireLevelPermissions enforces the
// inventory grants. The stock ledger (movements) is the domain's event
// feed — every recorded movement emits inventory.movement.recorded.
apiV1Routes.route("/", inventoryIngredientsRoutes);
apiV1Routes.route("/", inventoryUnitConversionsRoutes);
apiV1Routes.route("/", inventoryStockRoutes);
apiV1Routes.route("/", inventorySuppliersRoutes);
apiV1Routes.route("/", inventoryPurchaseOrdersRoutes);
apiV1Routes.route("/", inventoryRecipesRoutes);
apiV1Routes.route("/", inventoryModifierLinksRoutes);
apiV1Routes.route("/", inventoryCountsRoutes);
apiV1Routes.route("/", inventoryParLevelsRoutes);

// workspace-scoped floor routes (Phase 3 — floor): same mount pattern as the
// catalog and inventory routes; the workspace is addressed only by the
// x-workspace-id header and requireLevelPermissions enforces the floor
// grants. The table state machine runs service-side — every transition
// writes a table_state_history row and emits its floor.table.* event.
apiV1Routes.route("/", floorSectionsRoutes);
apiV1Routes.route("/", floorTablesRoutes);
apiV1Routes.route("/", floorReservationsRoutes);

// workspace-scoped order routes (Phase 4 — orders engine): same mount
// pattern; the workspace is addressed only by the x-workspace-id header
// and requireLevelPermissions enforces the order grants. Every mutating
// endpoint supports the Idempotency-Key header and optimistic-concurrency
// version; the lifecycle emits order.* events (fired courses drive the
// depletion subscriber and, in Phase 5, kitchen tickets).
apiV1Routes.route("/", ordersRoutes);

// workspace-scoped kitchen (KDS) routes: same mount pattern; the workspace
// is addressed only by the x-workspace-id header and requireLevelPermissions
// enforces the kitchen grants. Tickets are never created here — the kitchen
// subscriber turns fired courses into routed tickets; these routes operate
// the queue -> start -> bump -> recall flow (docs/plan/05-kitchen.md).
apiV1Routes.route("/", kitchenRoutes);

// workspace-scoped activity feed: same mount pattern as the catalog routes;
// activity:read is granted to every workspace role, so any member can read
// the audit context behind workspace-scoped events.
apiV1Routes.route("/", activityRoutes);

// workspace-scoped SSE event stream: same mount pattern; event:read is
// granted to every workspace role (the stream is the live counterpart of
// the activity feed).
apiV1Routes.route("/", eventsRoutes);

// workspace-scoped webhook subscription management: same mount pattern;
// webhook:manage is granted only to the workspace admin role (and the
// organization owner's implicit admin).
apiV1Routes.route("/", webhooksRoutes);

// global error handling, keep this after all routes
apiV1Routes.notFound((c) => new NotFoundError().handle(c));

apiV1Routes.onError((error, c) => {
  if (error instanceof NotFoundError) {
    return error.handle(c);
  }

  if (error instanceof ForbiddenError) {
    return error.handle(c);
  }

  if (error instanceof ConflictError) {
    return error.handle(c);
  }

  logger.error(
    { err: error, requestId: c.get("requestId") },
    "unhandled api error",
  );
  return new InternalError().handle(c);
});

export { apiV1Routes };
