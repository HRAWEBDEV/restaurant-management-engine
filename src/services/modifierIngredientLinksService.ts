import { z } from "@hono/zod-openapi";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import { ingredients } from "../db/schemas/ingredients";
import {
  modifierIngredientLinks,
  selectModifierIngredientLinkSchema,
} from "../db/schemas/modifierIngredientLinks";
import { modifierGroups } from "../db/schemas/modifierGroups";
import { modifiers } from "../db/schemas/modifiers";
import { workspaces } from "../db/schemas/workspaces";
import { modifierIngredientLinkActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { dispatchDomainEvent } from "../events/bus";
import { InternalError } from "../utils/InternalError";
import { NotFoundError } from "../utils/NotFoundError";
import { resolveConversionFactor } from "./inventory/unitConversions";
import { EventLogger } from "./eventLoggerService";
import { ActivityLogger } from "./activityLoggerService";
import { UsersService } from "./usersService";

const modifierLinkInputSchema = z.object({
  ingredientId: z.uuid(),
  quantity: z.number().positive(),
  unit: z.string().min(1).max(50),
});

// PUT semantics: the array is the modifier's whole depletion set — an
// empty array clears it.
const replaceModifierLinksSchema = z.object({
  links: z.array(modifierLinkInputSchema),
});

type ReplaceModifierLinksInput = z.infer<typeof replaceModifierLinksSchema>;

type ReplaceModifierLinksProps = ReplaceModifierLinksInput & {
  modifierId: string;
  workspaceId: string;
  userId: string;
};

const modifierLinkSchema = selectModifierIngredientLinkSchema.extend({
  ingredientName: z.string(),
});

const replaceModifierLinksResponseSchema = z.object({
  links: z.array(modifierLinkSchema).nullable(),
});

type ReplaceModifierLinksResponse = z.infer<
  typeof replaceModifierLinksResponseSchema
>;

type ModifierLinkInput = z.infer<typeof modifierLinkInputSchema>;

/**
 * Data access service for modifier ingredient links — the depletion set
 * of a catalog modifier (picking "Extra Cheese" consumes stock too).
 *
 * The workspace scope rides on the modifier's group; the replace
 * validates that every ingredient belongs to the same workspace and
 * carries a unit with an explicit conversion to the ingredient's base
 * unit, then swaps the set wholesale on one transaction. The audit row and
 * event anchor on the modifier (the link rows are recreated on every
 * replace). Accepts either the shared db instance or a transaction
 * executor.
 */
class ModifierIngredientLinksService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Replaces the modifier's depletion set from a full list — rows in the
   * list replace the current set entirely (an empty list clears it). The
   * modifier must belong to the workspace through its group; every
   * ingredient must belong to the workspace and carry a convertible unit;
   * an ingredient may appear at most once. One
   * `modifier_ingredient_link.updated` activity row (anchored on the
   * modifier) and one `inventory.modifier_ingredient.updated` event are
   * written on the same transaction.
   *
   * Returns null when the modifier does not exist in this workspace;
   * raises NotFoundError for a foreign ingredient and ConflictError for a
   * duplicate ingredient or a missing unit conversion.
   */
  async replaceModifierIngredientLinks(
    props: ReplaceModifierLinksProps,
  ): Promise<ReplaceModifierLinksResponse> {
    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { links: null };
    }

    const scoped = await this.getScopedModifier(
      props.modifierId,
      props.workspaceId,
    );

    if (!scoped) {
      return { links: null };
    }

    const ingredientRows = await this.validateLinks(
      props.workspaceId,
      props.links,
    );

    const actorLabel = await this.getActorLabel(props.userId);

    const { links, event } = await this.db.transaction(async (tx) => {
      await tx
        .delete(modifierIngredientLinks)
        .where(eq(modifierIngredientLinks.modifierId, props.modifierId));

      if (props.links.length > 0) {
        await tx.insert(modifierIngredientLinks).values(
          props.links.map((link) => ({
            modifierId: props.modifierId,
            ingredientId: link.ingredientId,
            quantity: link.quantity,
            unit: link.unit,
          })),
        );
      }

      const rows = await tx
        .select({
          link: modifierIngredientLinks,
          ingredientName: ingredients.name,
        })
        .from(modifierIngredientLinks)
        .innerJoin(
          ingredients,
          eq(modifierIngredientLinks.ingredientId, ingredients.id),
        )
        .where(eq(modifierIngredientLinks.modifierId, props.modifierId))
        .orderBy(asc(ingredients.name));

      await new ActivityLogger(tx).recordChange(
        modifierIngredientLinkActivity,
        {
          organizationId,
          workspaceId: props.workspaceId,
          actor: { userId: props.userId, label: actorLabel },
          action: "updated",
          entityId: props.modifierId,
          summary: `${actorLabel} set ${props.links.length} depletion ingredient${props.links.length === 1 ? "" : "s"} on modifier "${scoped.modifierName}"`,
        },
      );

      const event = await new EventLogger(tx).record({
        organizationId,
        workspaceId: props.workspaceId,
        type: "inventory.modifier_ingredient.updated",
        payload: { modifierId: props.modifierId },
        actorUserId: props.userId,
      });

      return { links: rows, event };
    });

    dispatchDomainEvent(event);

    return {
      links: links.map((row) => ({
        ...row.link,
        ingredientName: row.ingredientName,
      })),
    };
  }

  /**
   * Validates the depletion set: ingredients must belong to the workspace,
   * appear at most once, and carry units with explicit conversions to the
   * ingredient's base unit.
   */
  private async validateLinks(
    workspaceId: string,
    links: ModifierLinkInput[],
  ) {
    const ingredientIds = links.map((link) => link.ingredientId);

    if (ingredientIds.length === 0) {
      return new Map<string, typeof ingredients.$inferSelect>();
    }

    if (new Set(ingredientIds).size !== ingredientIds.length) {
      throw new ConflictError(
        "each ingredient may appear at most once in a modifier's depletion set",
      );
    }

    const rows = await this.db
      .select()
      .from(ingredients)
      .where(
        and(
          eq(ingredients.workspaceId, workspaceId),
          inArray(ingredients.id, ingredientIds),
        ),
      );
    const byId = new Map(rows.map((row) => [row.id, row] as const));

    for (const link of links) {
      const ingredient = byId.get(link.ingredientId);

      if (!ingredient) {
        throw new NotFoundError("ingredient not found in this workspace");
      }

      const factor = await resolveConversionFactor(
        this.db,
        workspaceId,
        link.unit,
        ingredient.baseUnit,
      );

      if (factor === null) {
        throw new ConflictError(
          `no unit conversion from "${link.unit}" to "${ingredient.baseUnit}" is declared in this workspace`,
        );
      }
    }

    return byId;
  }

  /**
   * A modifier joined with its group's workspace, scoped to that
   * workspace. Returns null when the modifier does not exist in it.
   */
  private async getScopedModifier(modifierId: string, workspaceId: string) {
    const [row] = await this.db
      .select({ id: modifiers.id, modifierName: modifiers.name })
      .from(modifiers)
      .innerJoin(modifierGroups, eq(modifiers.modifierGroupId, modifierGroups.id))
      .where(
        and(
          eq(modifiers.id, modifierId),
          eq(modifierGroups.workspaceId, workspaceId),
        ),
      )
      .limit(1);

    return row ?? null;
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
  ReplaceModifierLinksInput,
  ReplaceModifierLinksProps,
  ReplaceModifierLinksResponse,
};
export {
  replaceModifierLinksSchema,
  replaceModifierLinksResponseSchema,
  ModifierIngredientLinksService,
};
