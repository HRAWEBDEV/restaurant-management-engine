import { z } from "@hono/zod-openapi";
import { and, asc, count, eq, ilike, isNull, max, type SQL } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import { catalogCategories } from "../db/schemas/catalogCategories";
import { taxClasses } from "../db/schemas/taxClasses";
import { kitchenStations } from "../db/schemas/kitchenStations";
import { menuItems, selectMenuItemSchema } from "../db/schemas/menuItems";
import { workspaces } from "../db/schemas/workspaces";
import { menuItemActivity } from "../utils/activityDefinitions";
import { InternalError } from "../utils/InternalError";
import { NotFoundError } from "../utils/NotFoundError";
import { dispatchDomainEvent } from "../events/bus";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const defaultMenuItemsLimit = 50;
const maxMenuItemsLimit = 100;

const createMenuItemSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().nullable().optional(),
  categoryId: z.uuid().nullable().optional(),
  // Integer minor units (e.g. 1250 = $12.50); never decimals.
  basePrice: z.number().int().min(0).openapi({ example: 1250 }),
  taxClassId: z.uuid().nullable().optional(),
  stationId: z.uuid().nullable().optional(),
});

type CreateMenuItemInput = z.infer<typeof createMenuItemSchema>;

type CreateMenuItemProps = CreateMenuItemInput & {
  workspaceId: string;
  userId: string;
};

const createMenuItemResponseSchema = z.object({
  item: selectMenuItemSchema.nullable(),
});

type CreateMenuItemResponse = z.infer<typeof createMenuItemResponseSchema>;

const updateMenuItemSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().nullable().optional(),
  basePrice: z.number().int().min(0).optional().openapi({ example: 1500 }),
  categoryId: z.uuid().nullable().optional(),
  taxClassId: z.uuid().nullable().optional(),
  stationId: z.uuid().nullable().optional(),
  isActive: z.boolean().optional(),
});

type UpdateMenuItemInput = z.infer<typeof updateMenuItemSchema>;

type UpdateMenuItemProps = UpdateMenuItemInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const updateMenuItemResponseSchema = z.object({
  item: selectMenuItemSchema.nullable(),
});

type UpdateMenuItemResponse = z.infer<typeof updateMenuItemResponseSchema>;

const updateMenuItemImageResponseSchema = z.object({
  item: selectMenuItemSchema.nullable(),
  previousImage: z.string().nullable(),
});

type UpdateMenuItemImageResponse = z.infer<
  typeof updateMenuItemImageResponseSchema
>;

type UpdateMenuItemImageProps = {
  id: string;
  workspaceId: string;
  image: string;
  userId: string;
};

type DeleteMenuItemImageProps = {
  id: string;
  workspaceId: string;
  userId: string;
};

const setSoldOutSchema = z.object({
  // Null/omitted: sold out until manually restocked; a timestamp: auto-expiry
  // (the item is orderable again once the moment passes).
  until: z.coerce.date().nullable().optional(),
});

type SetSoldOutInput = z.infer<typeof setSoldOutSchema>;

type SetSoldOutProps = SetSoldOutInput & {
  id: string;
  workspaceId: string;
  userId: string;
};

const getMenuItemsFiltersSchema = z.object({
  workspaceId: z.uuid(),
  categoryId: z.uuid().optional(),
  active: z.boolean().optional(),
  q: z.string().min(1).max(100).optional(),
  limit: z.number().int().min(1).max(maxMenuItemsLimit).optional(),
  offset: z.number().int().min(0).optional(),
});

type GetMenuItemsFilters = z.infer<typeof getMenuItemsFiltersSchema>;

type GetMenuItemsProps = {
  filters: GetMenuItemsFilters;
};

const getMenuItemsResponseSchema = z.object({
  items: z.array(selectMenuItemSchema),
  total: z.number().int().min(0),
});

type GetMenuItemsResponse = z.infer<typeof getMenuItemsResponseSchema>;

type GetMenuItemByIdProps = {
  id: string;
  workspaceId: string;
};

const getMenuItemByIdResponseSchema = z.object({
  item: selectMenuItemSchema.nullable(),
});

type GetMenuItemByIdResponse = z.infer<typeof getMenuItemByIdResponseSchema>;

/** Whether two nullable instants are the same moment. */
function sameInstant(a: Date | null, b: Date | null) {
  if (a === null && b === null) {
    return true;
  }

  if (a === null || b === null) {
    return false;
  }

  return a.getTime() === b.getTime();
}

/**
 * Data access service for menu items — the sellable units of the catalog.
 *
 * Every query is scoped by `workspaceId`; permissions are enforced by the
 * route layer. Deletion is archiving (`is_active = false`): rows stay
 * referenceable by future orders. The 86 (sold out) switch is a first-class
 * transition with its own audit verb and event, so ordering channels can
 * react. Referenced categories / tax classes / stations must belong to the
 * same workspace — a foreign id raises `NotFoundError`. Accepts either the
 * shared db instance or a transaction executor, so the same service can be
 * reused inside `db.transaction(...)` blocks.
 */
class MenuItemsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns a page of the workspace's items, position first (oldest created
   * breaks ties), optionally narrowed to a category, the active flag, and a
   * case-insensitive name search (`q`). `total` is the unpaginated match
   * count so offset clients can render page counts.
   */
  async getMenuItems(props: GetMenuItemsProps): Promise<GetMenuItemsResponse> {
    const conditions: SQL[] = [
      eq(menuItems.workspaceId, props.filters.workspaceId),
    ];

    if (props.filters.categoryId !== undefined) {
      conditions.push(eq(menuItems.categoryId, props.filters.categoryId));
    }

    if (props.filters.active !== undefined) {
      conditions.push(eq(menuItems.isActive, props.filters.active));
    }

    if (props.filters.q !== undefined) {
      conditions.push(ilike(menuItems.name, `%${props.filters.q}%`));
    }

    const where = and(...conditions);
    const limit = props.filters.limit ?? defaultMenuItemsLimit;
    const offset = props.filters.offset ?? 0;

    const [countRow] = await this.db
      .select({ total: count() })
      .from(menuItems)
      .where(where);

    const items = await this.db
      .select()
      .from(menuItems)
      .where(where)
      .orderBy(asc(menuItems.position), asc(menuItems.createdAt))
      .limit(limit)
      .offset(offset);

    return { items, total: countRow?.total ?? 0 };
  }

  /**
   * Returns a single item scoped to the workspace, or null when the id is
   * unknown or belongs to another workspace.
   */
  async getMenuItemById(
    props: GetMenuItemByIdProps,
  ): Promise<GetMenuItemByIdResponse> {
    const [item] = await this.db
      .select()
      .from(menuItems)
      .where(
        and(
          eq(menuItems.id, props.id),
          eq(menuItems.workspaceId, props.workspaceId),
        ),
      )
      .limit(1);

    return { item: item ?? null };
  }

  /**
   * Creates an item in the workspace, appended to the end of its category's
   * order (max position + 1; items without a category share the workspace's
   * null bucket). `base_price` is integer minor units. A `menu_item.created`
   * activity row and a notification-only event row are written on the same
   * transaction. A category/tax class/station id that does not belong to the
   * workspace raises `NotFoundError`.
   *
   * Returns null when the workspace does not exist.
   */
  async createMenuItem(
    props: CreateMenuItemProps,
  ): Promise<CreateMenuItemResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { item: null };
    }

    await this.assertReferencesInWorkspace({
      workspaceId: props.workspaceId,
      categoryId: props.categoryId,
      taxClassId: props.taxClassId,
      stationId: props.stationId,
    });

    const categoryId = props.categoryId ?? null;
    const [maxRow] = await this.db
      .select({ maxPosition: max(menuItems.position) })
      .from(menuItems)
      .where(
        and(
          eq(menuItems.workspaceId, props.workspaceId),
          categoryId === null
            ? isNull(menuItems.categoryId)
            : eq(menuItems.categoryId, categoryId),
        ),
      );

    const position = (maxRow?.maxPosition ?? -1) + 1;
    const actorLabel = await this.getActorLabel(props.userId);

    const { item, event } = await this.db.transaction(async (tx) => {
      const [item] = await tx
        .insert(menuItems)
        .values({
          workspaceId: props.workspaceId,
          name: props.name,
          description: props.description ?? null,
          categoryId,
          basePrice: props.basePrice,
          taxClassId: props.taxClassId ?? null,
          stationId: props.stationId ?? null,
          position,
        })
        .returning();

      if (!item) {
        throw new InternalError("menu item insert returned no row");
      }

      await new ActivityLogger(tx).recordChange(menuItemActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "created",
        entityId: item.id,
        after: item,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.item.created",
        payload: { itemId: item.id },
        actorUserId: props.userId,
      });

      return { item, event };
    });

    dispatchDomainEvent(event);

    return { item };
  }

  /**
   * Updates an item's name, description, price, references, and/or active
   * flag scoped to the workspace. A no-change request returns the current
   * row without writing an audit row. A `menu_item.updated` activity row with
   * the field-level diff is written on the same transaction. A referenced
   * category/tax class/station id that does not belong to the workspace
   * raises `NotFoundError`; a null id clears the reference.
   *
   * Returns null when the item does not exist in this workspace.
   */
  async updateMenuItem(
    props: UpdateMenuItemProps,
  ): Promise<UpdateMenuItemResponse> {
    const { item: existing } = await this.getMenuItemById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { item: null };
    }

    const values: Partial<typeof menuItems.$inferInsert> = {};

    if (props.name !== undefined && props.name !== existing.name) {
      values.name = props.name;
    }

    if (
      props.description !== undefined &&
      props.description !== existing.description
    ) {
      values.description = props.description;
    }

    if (
      props.basePrice !== undefined &&
      props.basePrice !== existing.basePrice
    ) {
      values.basePrice = props.basePrice;
    }

    if (props.categoryId !== undefined && props.categoryId !== existing.categoryId) {
      values.categoryId = props.categoryId;
    }

    if (props.taxClassId !== undefined && props.taxClassId !== existing.taxClassId) {
      values.taxClassId = props.taxClassId;
    }

    if (props.stationId !== undefined && props.stationId !== existing.stationId) {
      values.stationId = props.stationId;
    }

    if (props.isActive !== undefined && props.isActive !== existing.isActive) {
      values.isActive = props.isActive;
    }

    if (Object.keys(values).length === 0) {
      return { item: existing };
    }

    await this.assertReferencesInWorkspace({
      workspaceId: props.workspaceId,
      categoryId: values.categoryId,
      taxClassId: values.taxClassId,
      stationId: values.stationId,
    });

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { item: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { item, event } = await this.db.transaction(async (tx) => {
      const [item] = await tx
        .update(menuItems)
        .set(values)
        .where(
          and(
            eq(menuItems.id, props.id),
            eq(menuItems.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!item) {
        throw new InternalError("menu item update returned no row");
      }

      await new ActivityLogger(tx).recordChange(menuItemActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "updated",
        entityId: item.id,
        before: existing,
        after: item,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.item.updated",
        payload: { itemId: item.id },
        actorUserId: props.userId,
      });

      return { item, event };
    });

    dispatchDomainEvent(event);

    return { item };
  }

  /**
   * Sets an item's image to a freshly stored asset path (the route saves the
   * file first), returning the previous path so the caller can remove the
   * replaced file. A `menu_item.updated` activity row (diff over `image`) and
   * a notification-only event row are written on the same transaction.
   *
   * Returns a null item when the item does not exist in this workspace.
   */
  async updateMenuItemImage(
    props: UpdateMenuItemImageProps,
  ): Promise<UpdateMenuItemImageResponse> {
    const { item: existing } = await this.getMenuItemById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { item: null, previousImage: null };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { item: null, previousImage: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { item, event } = await this.db.transaction(async (tx) => {
      const [item] = await tx
        .update(menuItems)
        .set({ image: props.image })
        .where(
          and(
            eq(menuItems.id, props.id),
            eq(menuItems.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!item) {
        throw new InternalError("menu item image update returned no row");
      }

      await new ActivityLogger(tx).recordChange(menuItemActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "updated",
        entityId: item.id,
        before: existing,
        after: item,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.item.updated",
        payload: { itemId: item.id },
        actorUserId: props.userId,
      });

      return { item, event };
    });

    dispatchDomainEvent(event);

    return { item, previousImage: existing.image };
  }

  /**
   * Clears an item's image (`image = null`), returning the previous path so
   * the caller can remove the stored file. A `menu_item.updated` activity row
   * (diff over `image`) and a notification-only event row are written on the
   * same transaction; clearing an image-less item returns the current row
   * without writing an audit row.
   *
   * Returns a null item when the item does not exist in this workspace.
   */
  async deleteMenuItemImage(
    props: DeleteMenuItemImageProps,
  ): Promise<UpdateMenuItemImageResponse> {
    const { item: existing } = await this.getMenuItemById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { item: null, previousImage: null };
    }

    if (existing.image === null) {
      return { item: existing, previousImage: null };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { item: null, previousImage: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { item, event } = await this.db.transaction(async (tx) => {
      const [item] = await tx
        .update(menuItems)
        .set({ image: null })
        .where(
          and(
            eq(menuItems.id, props.id),
            eq(menuItems.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!item) {
        throw new InternalError("menu item image deletion returned no row");
      }

      await new ActivityLogger(tx).recordChange(menuItemActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "updated",
        entityId: item.id,
        before: existing,
        after: item,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.item.updated",
        payload: { itemId: item.id },
        actorUserId: props.userId,
      });

      return { item, event };
    });

    dispatchDomainEvent(event);

    return { item, previousImage: existing.image };
  }

  /**
   * Archives an item (`is_active = false`) instead of deleting it, so rows
   * stay referenceable by future orders. Archiving an already archived item
   * returns the current row without writing an audit row. A
   * `menu_item.archived` activity row and a notification-only event row are
   * written on the same transaction.
   *
   * Returns null when the item does not exist in this workspace.
   */
  async archiveMenuItem(
    props: GetMenuItemByIdProps & { userId: string },
  ): Promise<UpdateMenuItemResponse> {
    const { item: existing } = await this.getMenuItemById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { item: null };
    }

    if (!existing.isActive) {
      return { item: existing };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { item: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { item, event } = await this.db.transaction(async (tx) => {
      const [item] = await tx
        .update(menuItems)
        .set({ isActive: false })
        .where(
          and(
            eq(menuItems.id, props.id),
            eq(menuItems.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!item) {
        throw new InternalError("menu item archive returned no row");
      }

      await new ActivityLogger(tx).recordChange(menuItemActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "archived",
        entityId: item.id,
        before: existing,
        after: item,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.item.archived",
        payload: { itemId: item.id },
        actorUserId: props.userId,
      });

      return { item, event };
    });

    dispatchDomainEvent(event);

    return { item };
  }

  /**
   * Marks the item sold out (the 86 switch), optionally with an auto-expiry
   * moment — after `until` passes the item is orderable again without any
   * write. Re-marking with the same expiry returns the current row without
   * writing an audit row. A `menu_item.sold_out` activity row and a
   * `catalog.item.sold_out` event (the propagation hook ordering channels
   * subscribe to) are written on the same transaction.
   *
   * Returns null when the item does not exist in this workspace.
   */
  async setSoldOut(props: SetSoldOutProps): Promise<UpdateMenuItemResponse> {
    const { item: existing } = await this.getMenuItemById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { item: null };
    }

    const until = props.until ?? null;

    if (existing.isSoldOut && sameInstant(existing.soldOutUntil, until)) {
      return { item: existing };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { item: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { item, event } = await this.db.transaction(async (tx) => {
      const [item] = await tx
        .update(menuItems)
        .set({ isSoldOut: true, soldOutUntil: until })
        .where(
          and(
            eq(menuItems.id, props.id),
            eq(menuItems.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!item) {
        throw new InternalError("menu item sold-out update returned no row");
      }

      await new ActivityLogger(tx).recordChange(menuItemActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "sold_out",
        entityId: item.id,
        before: existing,
        after: item,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.item.sold_out",
        payload: { itemId: item.id },
        actorUserId: props.userId,
      });

      return { item, event };
    });

    dispatchDomainEvent(event);

    return { item };
  }

  /**
   * Restocks the item (clears the 86 switch and its expiry). Restocking an
   * item that is not sold out returns the current row without writing an
   * audit row. A `menu_item.restocked` activity row and a
   * `catalog.item.restocked` event are written on the same transaction.
   *
   * Returns null when the item does not exist in this workspace.
   */
  async restockMenuItem(
    props: GetMenuItemByIdProps & { userId: string },
  ): Promise<UpdateMenuItemResponse> {
    const { item: existing } = await this.getMenuItemById({
      id: props.id,
      workspaceId: props.workspaceId,
    });

    if (!existing) {
      return { item: null };
    }

    if (!existing.isSoldOut) {
      return { item: existing };
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { item: null };
    }

    const actorLabel = await this.getActorLabel(props.userId);

    const { item, event } = await this.db.transaction(async (tx) => {
      const [item] = await tx
        .update(menuItems)
        .set({ isSoldOut: false, soldOutUntil: null })
        .where(
          and(
            eq(menuItems.id, props.id),
            eq(menuItems.workspaceId, props.workspaceId),
          ),
        )
        .returning();

      if (!item) {
        throw new InternalError("menu item restock returned no row");
      }

      await new ActivityLogger(tx).recordChange(menuItemActivity, {
        organizationId,
        workspaceId: props.workspaceId,
        actor: { userId: props.userId, label: actorLabel },
        action: "restocked",
        entityId: item.id,
        before: existing,
        after: item,
      });

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "catalog.item.restocked",
        payload: { itemId: item.id },
        actorUserId: props.userId,
      });

      return { item, event };
    });

    dispatchDomainEvent(event);

    return { item };
  }

  /**
   * A non-null category / tax class / station id must reference a row of the
   * same workspace — otherwise the id is indistinguishable from a missing one
   * and reported as not found. Null ids clear a reference and are fine.
   */
  private async assertReferencesInWorkspace(
    props: {
      workspaceId: string;
      categoryId?: string | null;
      taxClassId?: string | null;
      stationId?: string | null;
    },
  ) {
    if (props.categoryId) {
      const [row] = await this.db
        .select({ id: catalogCategories.id })
        .from(catalogCategories)
        .where(
          and(
            eq(catalogCategories.id, props.categoryId),
            eq(catalogCategories.workspaceId, props.workspaceId),
          ),
        )
        .limit(1);

      if (!row) {
        throw new NotFoundError("category not found in this workspace");
      }
    }

    if (props.taxClassId) {
      const [row] = await this.db
        .select({ id: taxClasses.id })
        .from(taxClasses)
        .where(
          and(
            eq(taxClasses.id, props.taxClassId),
            eq(taxClasses.workspaceId, props.workspaceId),
          ),
        )
        .limit(1);

      if (!row) {
        throw new NotFoundError("tax class not found in this workspace");
      }
    }

    if (props.stationId) {
      const [row] = await this.db
        .select({ id: kitchenStations.id })
        .from(kitchenStations)
        .where(
          and(
            eq(kitchenStations.id, props.stationId),
            eq(kitchenStations.workspaceId, props.workspaceId),
          ),
        )
        .limit(1);

      if (!row) {
        throw new NotFoundError("kitchen station not found in this workspace");
      }
    }
  }

  /**
   * Resolves the organization a workspace belongs to, for the audit rows'
   * tenant scope. Returns null when the workspace does not exist.
   */
  private async getWorkspaceOrganizationId(workspaceId: string) {
    const [workspace] = await this.db
      .select({ organizationId: workspaces.organizationId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);

    return workspace?.organizationId ?? null;
  }

  /**
   * Snapshot label for the audit row; survives later user renames/deletes.
   */
  private async getActorLabel(userId: string) {
    const { user: actor } = await new UsersService(this.db).getUserById({
      id: userId,
    });

    return actor?.name ?? "unknown user";
  }
}

export type {
  GetMenuItemsProps,
  GetMenuItemsFilters,
  GetMenuItemsResponse,
  GetMenuItemByIdProps,
  GetMenuItemByIdResponse,
  CreateMenuItemInput,
  CreateMenuItemProps,
  CreateMenuItemResponse,
  UpdateMenuItemInput,
  UpdateMenuItemProps,
  UpdateMenuItemResponse,
  UpdateMenuItemImageProps,
  UpdateMenuItemImageResponse,
  DeleteMenuItemImageProps,
  SetSoldOutInput,
  SetSoldOutProps,
};
export {
  createMenuItemSchema,
  createMenuItemResponseSchema,
  updateMenuItemSchema,
  updateMenuItemResponseSchema,
  updateMenuItemImageResponseSchema,
  setSoldOutSchema,
  getMenuItemsFiltersSchema,
  getMenuItemsResponseSchema,
  getMenuItemByIdResponseSchema,
  MenuItemsService,
};
