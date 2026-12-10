import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { modifierGroups } from "../../db/schemas/modifierGroups";
import { modifiers } from "../../db/schemas/modifiers";
import { ConflictError } from "../../utils/ConflictError";
import { NotFoundError } from "../../utils/NotFoundError";
import { IngredientsService } from "../ingredientsService";
import { ModifierIngredientLinksService } from "../modifierIngredientLinksService";

const ingredientsService = new IngredientsService(testDb);
const linksService = new ModifierIngredientLinksService(testDb);

async function createModifier(workspaceId: string, name: string) {
  const [group] = await testDb
    .insert(modifierGroups)
    .values({ workspaceId, name: "Extras" })
    .returning();

  if (!group) {
    throw new Error("modifier group was not created");
  }

  const [modifier] = await testDb
    .insert(modifiers)
    .values({ modifierGroupId: group.id, name, priceDelta: 100 })
    .returning();

  if (!modifier) {
    throw new Error("modifier was not created");
  }

  return modifier;
}
async function createIngredient(
  workspaceId: string,
  userId: string,
  name: string,
) {
  const { ingredient } = await ingredientsService.createIngredient({
    workspaceId,
    userId,
    name,
    baseUnit: "gram",
    costPerBaseUnit: 5,
  });

  if (!ingredient) {
    throw new Error(`ingredient "${name}" was not created`);
  }

  return ingredient;
}

describe("ModifierIngredientLinksService.replaceModifierIngredientLinks", () => {
  it("replaces the depletion set wholesale and audits against the modifier", async () => {
    const { user, workspace } = await createTenant(testDb);
    const modifier = await createModifier(workspace.id, "Extra Cheese");
    const cheese = await createIngredient(workspace.id, user.id, "Cheese");
    const flour = await createIngredient(workspace.id, user.id, "Flour");

    await linksService.replaceModifierIngredientLinks({
      modifierId: modifier.id,
      workspaceId: workspace.id,
      userId: user.id,
      links: [
        { ingredientId: cheese.id, quantity: 20, unit: "gram" },
        { ingredientId: flour.id, quantity: 5, unit: "gram" },
      ],
    });

    const { links } = await linksService.replaceModifierIngredientLinks({
      modifierId: modifier.id,
      workspaceId: workspace.id,
      userId: user.id,
      links: [{ ingredientId: cheese.id, quantity: 30, unit: "gram" }],
    });

    expect(links?.map((link) => link.ingredientName)).toEqual(["Cheese"]);
    expect(links?.[0]?.quantity).toBe(30);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, modifier.id))
      .orderBy(activityLogs.id);
    expect(logs).toHaveLength(2);
    expect(logs.every((log) => log.action === "updated")).toBe(true);
    expect(logs[1]?.summary).toContain("1 depletion ingredient");

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id));
    expect(
      events.filter((event) => event.type === "inventory.modifier_ingredient.updated"),
    ).toHaveLength(2);
  });

  it("clears the set with an empty list", async () => {
    const { user, workspace } = await createTenant(testDb);
    const modifier = await createModifier(workspace.id, "Extra Cheese");
    const cheese = await createIngredient(workspace.id, user.id, "Cheese");

    await linksService.replaceModifierIngredientLinks({
      modifierId: modifier.id,
      workspaceId: workspace.id,
      userId: user.id,
      links: [{ ingredientId: cheese.id, quantity: 20, unit: "gram" }],
    });

    const { links } = await linksService.replaceModifierIngredientLinks({
      modifierId: modifier.id,
      workspaceId: workspace.id,
      userId: user.id,
      links: [],
    });

    expect(links).toHaveLength(0);
  });

  it("returns null for a modifier of another workspace and validates the set", async () => {
    const { user, workspace } = await createTenant(testDb);
    const other = await createTenant(testDb);
    const foreignModifier = await createModifier(other.workspace.id, "Foreign");
    const cheese = await createIngredient(workspace.id, user.id, "Cheese");

    const { links } = await linksService.replaceModifierIngredientLinks({
      modifierId: foreignModifier.id,
      workspaceId: workspace.id,
      userId: user.id,
      links: [{ ingredientId: cheese.id, quantity: 1, unit: "gram" }],
    });
    expect(links).toBeNull();

    // Duplicate ingredient in one set.
    const modifier = await createModifier(workspace.id, "Extra Cheese");
    await expect(
      linksService.replaceModifierIngredientLinks({
        modifierId: modifier.id,
        workspaceId: workspace.id,
        userId: user.id,
        links: [
          { ingredientId: cheese.id, quantity: 1, unit: "gram" },
          { ingredientId: cheese.id, quantity: 2, unit: "gram" },
        ],
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // A unit without a conversion to the base unit.
    await expect(
      linksService.replaceModifierIngredientLinks({
        modifierId: modifier.id,
        workspaceId: workspace.id,
        userId: user.id,
        links: [{ ingredientId: cheese.id, quantity: 1, unit: "sack" }],
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // A foreign ingredient.
    await expect(
      linksService.replaceModifierIngredientLinks({
        modifierId: modifier.id,
        workspaceId: workspace.id,
        userId: user.id,
        links: [
          {
            ingredientId: "00000000-0000-4000-8000-0000000000aa",
            quantity: 1,
            unit: "gram",
          },
        ],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
