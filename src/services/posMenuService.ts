import { z } from "@hono/zod-openapi";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  availabilityWindows,
} from "../db/schemas/availabilityWindows";
import {
  catalogCategories,
  selectCatalogCategorySchema,
} from "../db/schemas/catalogCategories";
import {
  itemModifierGroups,
} from "../db/schemas/itemModifierGroups";
import {
  itemVariants,
  selectItemVariantSchema,
} from "../db/schemas/itemVariants";
import { menuItems, selectMenuItemSchema } from "../db/schemas/menuItems";
import {
  modifierGroupNesting,
} from "../db/schemas/modifierGroupNesting";
import {
  modifierGroups,
  selectModifierGroupSchema,
} from "../db/schemas/modifierGroups";
import {
  modifiers,
  selectModifierSchema,
} from "../db/schemas/modifiers";
import { workspaces } from "../db/schemas/workspaces";
import { currencyMinorUnits } from "../utils/currency";
import { resolveItemAvailability, toZonedNow } from "./catalog/itemAvailability";

const posMenuModifierGroupSchema = z.object({
  ...selectModifierGroupSchema.shape,
  // Flat-by-parent representation of the resolved nesting tree: every
  // group reachable from the item, top-level attachments carrying null,
  // nested children carrying their parent's id and their depth (0 for
  // attachments). Clients rebuild the (at most three-level) tree locally.
  parentGroupId: z.string().nullable(),
  depth: z.number().int().min(0),
  modifiers: z.array(selectModifierSchema),
});

const posMenuItemSchema = z.object({
  ...selectMenuItemSchema.shape,
  variants: z.array(selectItemVariantSchema),
  modifierGroups: z.array(posMenuModifierGroupSchema),
});

const posMenuCategorySchema = z.object({
  id: selectCatalogCategorySchema.shape.id,
  name: selectCatalogCategorySchema.shape.name,
  description: selectCatalogCategorySchema.shape.description,
  position: selectCatalogCategorySchema.shape.position,
  items: z.array(posMenuItemSchema),
});

const getPosMenuResponseSchema = z.object({
  menu: z.object({
    currency: z.string(),
    // Minor-unit exponent of the menu's currency: clients render and scale
    // amounts with it (USD 2, IRR 0). Amounts themselves stay raw integers.
    minorUnits: z.number().int().min(0).max(4),
    timezone: z.string(),
    generatedAt: z.string(),
    categories: z.array(posMenuCategorySchema),
  }),
});

type GetPosMenuResponse = z.infer<typeof getPosMenuResponseSchema>;

type GetPosMenuProps = {
  workspaceId: string;
  /** Overridable clock for tests; defaults to now. */
  now?: Date;
};

type MenuModifierGroupRow = typeof modifierGroups.$inferSelect & {
  parentGroupId: string | null;
  depth: number;
};

/**
 * The composite POS menu read (`GET /workspace/catalog/menu`) — the
 * endpoint POS clients poll. One workspace, one snapshot: active categories
 * → their active, currently-orderable items → all variants → all reachable
 * modifier groups (flat by parent, nesting rebuilt client-side) with their
 * active modifiers.
 *
 * Availability filtering is deliberate: archived categories and items never
 * leak, an 86'd item (unexpired) is out, and an item outside all of its
 * windows — interpreted in the workspace timezone — is out; categories left
 * with no orderable items are dropped so clients render a live menu, not a
 * database dump. Prices stay raw deltas: the client displays them; Phase 4
 * order validation resolves server-side via resolveItemPrice.
 */
class PosMenuService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Builds the workspace's current menu. Returns null when the workspace
   * does not exist.
   */
  async getPosMenu(props: GetPosMenuProps): Promise<GetPosMenuResponse | null> {
    const [workspace] = await this.db
      .select({
        id: workspaces.id,
        currency: workspaces.currency,
        timezone: workspaces.timezone,
      })
      .from(workspaces)
      .where(eq(workspaces.id, props.workspaceId))
      .limit(1);

    if (!workspace) {
      return null;
    }

    const now = props.now ?? new Date();
    const zoned = toZonedNow(now, workspace.timezone);

    const categories = await this.db
      .select()
      .from(catalogCategories)
      .where(
        and(
          eq(catalogCategories.workspaceId, props.workspaceId),
          eq(catalogCategories.isActive, true),
        ),
      )
      .orderBy(asc(catalogCategories.position), asc(catalogCategories.createdAt));

    // Active, categorized items only: uncategorized ones stay back-office
    // rows (the menu groups by category), archived ones never render.
    const items = await this.db
      .select()
      .from(menuItems)
      .where(
        and(
          eq(menuItems.workspaceId, props.workspaceId),
          eq(menuItems.isActive, true),
          isNotNull(menuItems.categoryId),
        ),
      )
      .orderBy(asc(menuItems.position), asc(menuItems.createdAt));

    if (items.length === 0) {
      return {
        menu: {
          currency: workspace.currency,
          minorUnits: currencyMinorUnits(workspace.currency),
          timezone: workspace.timezone,
          generatedAt: now.toISOString(),
          categories: [],
        },
      };
    }

    const itemIds = items.map((item) => item.id);

    const windows = await this.db
      .select()
      .from(availabilityWindows)
      .where(inArray(availabilityWindows.menuItemId, itemIds));

    const windowsByItem = new Map<
      string,
      Array<typeof availabilityWindows.$inferSelect>
    >();

    for (const window of windows) {
      const list = windowsByItem.get(window.menuItemId) ?? [];
      list.push(window);
      windowsByItem.set(window.menuItemId, list);
    }

    const orderableItems = items.filter((item) =>
      resolveItemAvailability({
        item,
        windows: windowsByItem.get(item.id) ?? [],
        zoned,
        now,
      }),
    );

    const orderableIds = new Set(orderableItems.map((item) => item.id));

    const variants = await this.db
      .select()
      .from(itemVariants)
      .where(inArray(itemVariants.menuItemId, [...orderableIds]))
      .orderBy(asc(itemVariants.position), asc(itemVariants.createdAt));

    const variantsByItem = new Map<
      string,
      Array<typeof itemVariants.$inferSelect>
    >();

    for (const variant of variants) {
      const list = variantsByItem.get(variant.menuItemId) ?? [];
      list.push(variant);
      variantsByItem.set(variant.menuItemId, list);
    }

    const { groupsByItem, modifiersByGroup } = await this.loadModifierGraph(
      props.workspaceId,
      [...orderableIds],
    );

    const categoriesById = new Map(categories.map((category) => [category.id, category]));
    const itemsByCategory = new Map<
      string,
      Array<typeof menuItems.$inferSelect>
    >();

    for (const item of orderableItems) {
      const categoryId = item.categoryId;

      if (!categoryId || !categoriesById.has(categoryId)) {
        continue;
      }

      const list = itemsByCategory.get(categoryId) ?? [];
      list.push(item);
      itemsByCategory.set(categoryId, list);
    }

    const menuCategories = categories
      .filter((category) => (itemsByCategory.get(category.id) ?? []).length > 0)
      .map((category) => ({
        id: category.id,
        name: category.name,
        description: category.description,
        position: category.position,
        items: (itemsByCategory.get(category.id) ?? []).map((item) => ({
          ...item,
          variants: variantsByItem.get(item.id) ?? [],
          modifierGroups: (groupsByItem.get(item.id) ?? []).map((group) => ({
            ...group,
            modifiers: modifiersByGroup.get(group.id) ?? [],
          })),
        })),
      }));

    return {
      menu: {
        currency: workspace.currency,
        minorUnits: currencyMinorUnits(workspace.currency),
        timezone: workspace.timezone,
        generatedAt: now.toISOString(),
        categories: menuCategories,
      },
    };
  }

  /**
   * Loads the modifier graph for the given items: top-level attachments
   * (active groups only), then nested children breadth-first (active only,
   * depth capped by the nesting invariant), plus the active modifiers of
   * every involved group. Returns both keyed by their consumer (item /
   * group).
   */
  private async loadModifierGraph(
    workspaceId: string,
    itemIds: Array<string>,
  ): Promise<{
    groupsByItem: Map<string, Array<MenuModifierGroupRow>>;
    modifiersByGroup: Map<string, Array<typeof modifiers.$inferSelect>>;
  }> {
    const groupsByItem = new Map<string, Array<MenuModifierGroupRow>>();
    const modifiersByGroup = new Map<
      string,
      Array<typeof modifiers.$inferSelect>
    >();

    if (itemIds.length === 0) {
      return { groupsByItem, modifiersByGroup };
    }

    // Top-level attachments, active groups only, attachment order.
    const attachments = await this.db
      .select({ attachment: itemModifierGroups, group: modifierGroups })
      .from(itemModifierGroups)
      .innerJoin(
        modifierGroups,
        eq(itemModifierGroups.modifierGroupId, modifierGroups.id),
      )
      .where(
        and(
          inArray(itemModifierGroups.menuItemId, itemIds),
          eq(modifierGroups.isActive, true),
        ),
      )
      .orderBy(
        asc(itemModifierGroups.position),
        asc(itemModifierGroups.createdAt),
      );

    const groupRowsById = new Map<string, typeof modifierGroups.$inferSelect>();
    const attachmentByItem = new Map<
      string,
      Array<{
        groupId: string;
        position: number;
        createdAt: Date;
      }>
    >();

    for (const { attachment, group } of attachments) {
      groupRowsById.set(group.id, group);

      const list = attachmentByItem.get(attachment.menuItemId) ?? [];
      list.push({
        groupId: group.id,
        position: attachment.position,
        createdAt: attachment.createdAt,
      });
      attachmentByItem.set(attachment.menuItemId, list);
    }

    // Breadth-first over the nesting edges, active children only, capped at
    // the invariant depth (top-level attachments are depth 0).
    type Level = { groupId: string; position: number; createdAt: Date };
    const currentLevel: Array<Level & { parentGroupId: string | null }> = [];

    for (const [itemId, list] of attachmentByItem) {
      for (const entry of list) {
        currentLevel.push({ ...entry, parentGroupId: null });
      }

      groupsByItem.set(itemId, []);
    }

    // Children discovered per parent, flattened into per-item lists below.
    const childrenByParent = new Map<
      string,
      Array<{ groupId: string; position: number; createdAt: Date }>
    >();

    for (let depth = 1; depth <= 2; depth += 1) {
      const parentIds = [...new Set(currentLevel.map((entry) => entry.groupId))];

      if (parentIds.length === 0) {
        break;
      }

      const edges = await this.db
        .select({
          nesting: modifierGroupNesting,
          group: modifierGroups,
        })
        .from(modifierGroupNesting)
        .innerJoin(
          modifierGroups,
          eq(modifierGroupNesting.childGroupId, modifierGroups.id),
        )
        .where(
          and(
            inArray(modifierGroupNesting.parentGroupId, parentIds),
            eq(modifierGroups.isActive, true),
          ),
        )
        .orderBy(
          asc(modifierGroupNesting.position),
          asc(modifierGroupNesting.createdAt),
        );

      const nextLevel: Array<Level & { parentGroupId: string | null }> = [];

      for (const { nesting, group } of edges) {
        groupRowsById.set(group.id, group);

        const list = childrenByParent.get(nesting.parentGroupId) ?? [];
        list.push({
          groupId: group.id,
          position: nesting.position,
          createdAt: nesting.createdAt,
        });
        childrenByParent.set(nesting.parentGroupId, list);

        nextLevel.push({
          groupId: group.id,
          position: nesting.position,
          createdAt: nesting.createdAt,
          parentGroupId: nesting.parentGroupId,
        });
      }

      currentLevel.length = 0;
      currentLevel.push(...nextLevel);
    }

    // Flatten each item's graph: attachments first (depth 0), then children
    // grouped by depth, keeping discovery order stable.
    for (const [itemId, attachmentList] of attachmentByItem) {
      const flat: Array<MenuModifierGroupRow> = [];

      for (const attachment of attachmentList) {
        const group = groupRowsById.get(attachment.groupId);

        if (group) {
          flat.push({ ...group, parentGroupId: null, depth: 0 });
        }
      }

      const visited = new Set(attachmentList.map((entry) => entry.groupId));

      for (let depth = 1; depth <= 2; depth += 1) {
        // Walk the current frontier: every group at depth - 1 that this item
        // already recorded.
        const frontier = flat
          .filter((group) => group.depth === depth - 1)
          .map((group) => group.id);

        for (const parentId of frontier) {
          for (const child of childrenByParent.get(parentId) ?? []) {
            if (visited.has(child.groupId)) {
              continue;
            }

            const group = groupRowsById.get(child.groupId);

            if (!group) {
              continue;
            }

            visited.add(child.groupId);
            flat.push({
              ...group,
              parentGroupId: parentId,
              depth,
            });
          }
        }
      }

      groupsByItem.set(itemId, flat);
    }

    // Active modifiers of every involved group, position order.
    const involvedGroupIds = [...groupRowsById.keys()];

    if (involvedGroupIds.length > 0) {
      const activeModifiers = await this.db
        .select()
        .from(modifiers)
        .where(
          and(
            inArray(modifiers.modifierGroupId, involvedGroupIds),
            eq(modifiers.isActive, true),
          ),
        )
        .orderBy(asc(modifiers.position), asc(modifiers.createdAt));

      for (const modifier of activeModifiers) {
        const list = modifiersByGroup.get(modifier.modifierGroupId) ?? [];
        list.push(modifier);
        modifiersByGroup.set(modifier.modifierGroupId, list);
      }
    }

    return { groupsByItem, modifiersByGroup };
  }
}

export type { GetPosMenuProps, GetPosMenuResponse };
export { getPosMenuResponseSchema, PosMenuService };
