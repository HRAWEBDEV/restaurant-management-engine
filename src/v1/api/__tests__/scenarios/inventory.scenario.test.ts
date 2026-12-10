import { describe, expect, it } from "bun:test";
import { testDb } from "../../../../db/__tests__/helpers/db";
import { createTenantWithSession } from "../../../../db/__tests__/helpers/factories";
import {
  app,
  jsonBody,
  jsonHeaders,
  tenantHeaders,
} from "./helpers";

/**
 * Journey 4 — a week of inventory operations. The owner sets up ingredients,
 * conversions, par levels, and a supplier; walks a purchase order through
 * its full lifecycle (and cancels a second one); depletes stock through
 * waste, tops it up with a manual adjustment; attaches depletion quantities
 * to a modifier; versions a recipe; and closes the week with a stock count
 * whose variance rewrites the projection. The stock ledger stays the source
 * of truth throughout.
 */

describe("scenario: operating inventory", () => {
  it("buys, wastes, adjusts, versions, and counts the stock", async () => {
    const tenant = await createTenantWithSession(testDb);
    const organizationId = tenant.organization.id;
    const workspaceId = tenant.workspace.id;
    const baseHeaders = {
      ...jsonHeaders(),
      cookie: tenant.cookie,
      ...tenantHeaders(organizationId, workspaceId),
    };
    const plainHeaders = {
      cookie: tenant.cookie,
      ...tenantHeaders(organizationId, workspaceId),
    };
    const inventory = "/api/v1/workspace/inventory";

    // The pantry: ingredients with base units and costs.
    const ingredientBodies = [
      { name: "Eggs", baseUnit: "each", costPerBaseUnit: 30 },
      { name: "Flour", baseUnit: "gram", costPerBaseUnit: 2 },
      { name: "Beef", baseUnit: "gram", costPerBaseUnit: 20 },
      { name: "Salt", baseUnit: "gram", costPerBaseUnit: 1 },
    ] as const;
    const ingredientIds: Record<string, string> = {};
    for (const body of ingredientBodies) {
      const created = await app.request(`${inventory}/ingredients`, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify(body),
      });
      expect(created.status).toBe(201);
      const { ingredient } = await jsonBody<{ ingredient: { id: string; isActive: boolean } }>(
        created,
      );
      expect(ingredient.isActive).toBe(true);
      ingredientIds[body.name] = ingredient.id;
    }
    expect(ingredientIds.Eggs).toBeTruthy();

    const duplicateIngredient = await app.request(`${inventory}/ingredients`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ name: "Eggs", baseUnit: "each" }),
    });
    expect(duplicateIngredient.status).toBe(409);

    const repriced = await app.request(
      `${inventory}/ingredients/${ingredientIds.Beef}`,
      {
        method: "PATCH",
        headers: baseHeaders,
        body: JSON.stringify({ costPerBaseUnit: 22 }),
      },
    );
    expect(repriced.status).toBe(200);

    const ingredientsList = await jsonBody<{
      ingredients: Array<{ name: string }>;
    }>(await app.request(`${inventory}/ingredients`, { headers: plainHeaders }));
    expect(ingredientsList.ingredients.length).toBeGreaterThanOrEqual(4);

    // Cases arrive; the conversion makes them countable in each.
    const conversion = await app.request(`${inventory}/unit-conversions`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ fromUnit: "case", toUnit: "each", factor: 24 }),
    });
    expect(conversion.status).toBe(201);

    const identityConversion = await app.request(`${inventory}/unit-conversions`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ fromUnit: "each", toUnit: "each", factor: 1 }),
    });
    expect(identityConversion.status).toBe(400);

    // Par levels tell the owner when to reorder.
    const parLevels = await app.request(`${inventory}/par-levels`, {
      method: "PUT",
      headers: baseHeaders,
      body: JSON.stringify({
        levels: [
          {
            ingredientId: ingredientIds.Eggs,
            parQuantity: 100,
            reorderThreshold: 24,
          },
          {
            ingredientId: ingredientIds.Flour,
            parQuantity: 2000,
            reorderThreshold: 400,
          },
        ],
      }),
    });
    expect(parLevels.status).toBe(200);
    const parLevelList = await jsonBody<{
      levels: Array<{ ingredientName: string }>;
    }>(await app.request(`${inventory}/par-levels`, { headers: plainHeaders }));
    expect(parLevelList.levels).toHaveLength(2);

    // The vendor.
    const supplier = await app.request(`${inventory}/suppliers`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ name: "Acme Foods", email: "sales@acme.example" }),
    });
    expect(supplier.status).toBe(201);
    const supplierId = (
      await jsonBody<{ supplier: { id: string } }>(supplier)
    ).supplier.id;

    const annotated = await app.request(
      `${inventory}/suppliers/${supplierId}`,
      {
        method: "PATCH",
        headers: baseHeaders,
        body: JSON.stringify({ notes: "Delivers Tuesdays" }),
      },
    );
    expect(annotated.status).toBe(200);

    const suppliersList = await jsonBody<{ suppliers: Array<{ id: string }> }>(
      await app.request(`${inventory}/suppliers`, { headers: plainHeaders }),
    );
    expect(suppliersList.suppliers).toHaveLength(1);

    // Order one: ordered, sent, received in two partial drops, closed.
    const firstOrder = await app.request(`${inventory}/purchase-orders`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        supplierId,
        expectedAt: "2026-12-15T10:00:00.000Z",
        reference: "PO-1001",
        lines: [
          {
            ingredientId: ingredientIds.Eggs,
            quantity: 2,
            unit: "case",
            unitCost: 4800,
          },
        ],
      }),
    });
    expect(firstOrder.status).toBe(201);
    const order = await jsonBody<{
      purchaseOrder: { id: string; status: string; lines: Array<{ id: string }> };
    }>(firstOrder);
    expect(order.purchaseOrder.status).toBe("draft");
    const orderId = order.purchaseOrder.id;
    const orderLineId = order.purchaseOrder.lines[0]?.id as string;

    const earlyReceive = await app.request(
      `${inventory}/purchase-orders/${orderId}/receive`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ lines: [{ lineId: orderLineId, quantity: 1 }] }),
      },
    );
    expect(earlyReceive.status).toBe(409);

    const sent = await app.request(
      `${inventory}/purchase-orders/${orderId}/send`,
      { method: "POST", headers: baseHeaders },
    );
    expect(sent.status).toBe(200);
    expect(
      (await jsonBody<{ purchaseOrder: { status: string } }>(sent)).purchaseOrder
        .status,
    ).toBe("sent");

    const firstDrop = await app.request(
      `${inventory}/purchase-orders/${orderId}/receive`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ lines: [{ lineId: orderLineId, quantity: 1 }] }),
      },
    );
    expect(firstDrop.status).toBe(200);
    expect(
      (
        await jsonBody<{
          purchaseOrder: { status: string; lines: Array<{ receivedQuantity: number }> };
        }>(firstDrop)
      ).purchaseOrder.lines[0]?.receivedQuantity,
    ).toBe(1);

    // Order two is cancelled before anything arrives.
    const secondOrder = await app.request(`${inventory}/purchase-orders`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        supplierId,
        reference: "PO-1002",
        lines: [
          {
            ingredientId: ingredientIds.Flour,
            quantity: 5,
            unit: "gram",
            unitCost: 2,
          },
        ],
      }),
    });
    expect(secondOrder.status).toBe(201);
    const secondOrderId = (
      await jsonBody<{ purchaseOrder: { id: string } }>(secondOrder)
    ).purchaseOrder.id;
    const cancelled = await app.request(
      `${inventory}/purchase-orders/${secondOrderId}/cancel`,
      { method: "POST", headers: baseHeaders },
    );
    expect(cancelled.status).toBe(200);
    expect(
      (await jsonBody<{ purchaseOrder: { status: string } }>(cancelled))
        .purchaseOrder.status,
    ).toBe("cancelled");

    // The rest of order one arrives and the order closes.
    const secondDrop = await app.request(
      `${inventory}/purchase-orders/${orderId}/receive`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ lines: [{ lineId: orderLineId, quantity: 1 }] }),
      },
    );
    expect(secondDrop.status).toBe(200);
    expect(
      (
        await jsonBody<{
          purchaseOrder: { lines: Array<{ receivedQuantity: number }> };
        }>(secondDrop)
      ).purchaseOrder.lines[0]?.receivedQuantity,
    ).toBe(2);

    const closed = await app.request(
      `${inventory}/purchase-orders/${orderId}/close`,
      { method: "POST", headers: baseHeaders },
    );
    expect(closed.status).toBe(200);

    const afterClose = await app.request(
      `${inventory}/purchase-orders/${orderId}/receive`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ lines: [{ lineId: orderLineId, quantity: 1 }] }),
      },
    );
    expect(afterClose.status).toBe(409);

    const orderDetail = await jsonBody<{
      purchaseOrder: { supplierName: string; lines: unknown[] };
    }>(
      await app.request(`${inventory}/purchase-orders/${orderId}`, {
        headers: plainHeaders,
      }),
    );
    expect(orderDetail.purchaseOrder.supplierName).toBe("Acme Foods");

    const ordersList = await jsonBody<{
      purchaseOrders: Array<{ status: string }>;
    }>(
      await app.request(`${inventory}/purchase-orders`, { headers: plainHeaders }),
    );
    expect(ordersList.purchaseOrders.length).toBeGreaterThanOrEqual(2);

    // The ledger projection: two cases received, 48 eggs on hand.
    const stockAfterReceive = await jsonBody<{
      stock: Array<{ name: string; onHand: number }>;
    }>(await app.request(`${inventory}/stock`, { headers: plainHeaders }));
    expect(
      stockAfterReceive.stock.find((row) => row.name === "Eggs")?.onHand,
    ).toBe(48);

    // Half a case broke; the waste is booked with a reason.
    const wasted = await app.request(`${inventory}/waste`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        ingredientId: ingredientIds.Eggs,
        quantity: 0.5,
        unit: "case",
        reason: "dropped a case",
      }),
    });
    expect(wasted.status).toBe(201);
    expect(
      (await jsonBody<{ movement: { quantity: number; type: string } }>(wasted))
        .movement,
    ).toMatchObject({ quantity: -12, type: "waste" });

    const unknownUnit = await app.request(`${inventory}/waste`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        ingredientId: ingredientIds.Eggs,
        quantity: 1,
        unit: "pallet",
        reason: "nope",
      }),
    });
    expect(unknownUnit.status).toBe(409);

    // Opening stock for the flour.
    const adjusted = await app.request(`${inventory}/adjustments`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        ingredientId: ingredientIds.Flour,
        quantity: 1000,
        unit: "gram",
        reason: "opening stock",
      }),
    });
    expect(adjusted.status).toBe(201);

    // Recipes: the burger consumes beef; revising bumps the version.
    const burger = await app.request("/api/v1/workspace/catalog/items", {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ name: "Burger", basePrice: 1400 }),
    });
    expect(burger.status).toBe(201);
    const burgerId = (await jsonBody<{ item: { id: string } }>(burger)).item.id;

    const recipe = await app.request(`${inventory}/recipes`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        menuItemId: burgerId,
        yieldQty: 2,
        ingredients: [
          { ingredientId: ingredientIds.Beef, quantity: 150, unit: "gram" },
        ],
      }),
    });
    expect(recipe.status).toBe(201);
    const recipeBody = await jsonBody<{
      recipe: {
        id: string;
        version: number;
        isCurrent: boolean;
        lines: Array<{ ingredientName: string; costPerBaseUnit: number }>;
      };
    }>(recipe);
    expect(recipeBody.recipe.version).toBe(1);
    expect(recipeBody.recipe.isCurrent).toBe(true);
    expect(recipeBody.recipe.lines[0]).toMatchObject({
      ingredientName: "Beef",
      costPerBaseUnit: 22,
    });

    const revised = await app.request(
      `${inventory}/recipes/${recipeBody.recipe.id}`,
      {
        method: "PATCH",
        headers: baseHeaders,
        body: JSON.stringify({ yieldQty: 3 }),
      },
    );
    expect(revised.status).toBe(200);
    const revisedBody = await jsonBody<{
      recipe: { id: string; version: number; isCurrent: boolean };
    }>(revised);
    expect(revisedBody.recipe.version).toBe(2);
    expect(revisedBody.recipe.isCurrent).toBe(true);

    const history = await jsonBody<{ recipe: { version: number; isCurrent: boolean } }>(
      await app.request(
        `${inventory}/recipes/${revisedBody.recipe.id}?version=1`,
        { headers: plainHeaders },
      ),
    );
    expect(history.recipe.version).toBe(1);
    expect(history.recipe.isCurrent).toBe(false);

    const recipeList = await jsonBody<{ recipes: Array<{ version: number }> }>(
      await app.request(`${inventory}/recipes`, { headers: plainHeaders }),
    );
    expect(recipeList.recipes.map((row) => row.version)).toEqual([2]);

    const unknownRecipeUnit = await app.request(`${inventory}/recipes`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        menuItemId: burgerId,
        yieldQty: 1,
        ingredients: [
          { ingredientId: ingredientIds.Beef, quantity: 1, unit: "sack" },
        ],
      }),
    });
    expect(unknownRecipeUnit.status).toBe(409);

    // Modifiers can deplete ingredients too: extra cheese costs 20 grams.
    const cheese = await app.request(`${inventory}/ingredients`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ name: "Cheese", baseUnit: "gram", costPerBaseUnit: 15 }),
    });
    expect(cheese.status).toBe(201);
    const cheeseId = (
      await jsonBody<{ ingredient: { id: string } }>(cheese)
    ).ingredient.id;

    const extrasGroup = await app.request(
      "/api/v1/workspace/catalog/modifier-groups",
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ name: "Extras" }),
      },
    );
    expect(extrasGroup.status).toBe(201);
    const extrasGroupId = (
      await jsonBody<{ modifierGroup: { id: string } }>(extrasGroup)
    ).modifierGroup.id;
    const extraCheese = await app.request(
      `/api/v1/workspace/catalog/modifier-groups/${extrasGroupId}/modifiers`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ name: "Extra Cheese", priceDelta: 100 }),
      },
    );
    expect(extraCheese.status).toBe(201);
    const extraCheeseId = (
      await jsonBody<{ modifier: { id: string } }>(extraCheese)
    ).modifier.id;

    const linked = await app.request(
      `${inventory}/modifiers/${extraCheeseId}/ingredients`,
      {
        method: "PUT",
        headers: baseHeaders,
        body: JSON.stringify({
          links: [{ ingredientId: cheeseId, quantity: 20, unit: "gram" }],
        }),
      },
    );
    expect(linked.status).toBe(200);
    expect(
      (await jsonBody<{ links: Array<{ ingredientName: string }> }>(linked))
        .links,
    ).toMatchObject([{ ingredientName: "Cheese" }]);

    const clearedLinks = await app.request(
      `${inventory}/modifiers/${extraCheeseId}/ingredients`,
      {
        method: "PUT",
        headers: baseHeaders,
        body: JSON.stringify({ links: [] }),
      },
    );
    expect(clearedLinks.status).toBe(200);

    // An ingredient referenced by a movement archives instead of deleting.
    await app.request(`${inventory}/waste`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        ingredientId: ingredientIds.Salt,
        quantity: 5,
        unit: "gram",
        reason: "spilled",
      }),
    });
    const archivedIngredient = await app.request(
      `${inventory}/ingredients/${ingredientIds.Salt}`,
      { method: "DELETE", headers: plainHeaders },
    );
    expect(archivedIngredient.status).toBe(200);
    expect(
      (await jsonBody<{ ingredient: { isActive: boolean } }>(archivedIngredient))
        .ingredient.isActive,
    ).toBe(false);

    // Week close: count the pantry; variances rewrite the projection.
    const openedCount = await app.request(`${inventory}/counts`, {
      method: "POST",
      headers: baseHeaders,
    });
    expect(openedCount.status).toBe(201);
    const countBody = await jsonBody<{ count: { id: string; status: string } }>(
      openedCount,
    );
    expect(countBody.count.status).toBe("open");

    const concurrentCount = await app.request(`${inventory}/counts`, {
      method: "POST",
      headers: baseHeaders,
    });
    expect(concurrentCount.status).toBe(409);

    const completed = await app.request(
      `${inventory}/counts/${countBody.count.id}/complete`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({
          lines: [
            {
              ingredientId: ingredientIds.Flour,
              quantity: 950,
              unit: "gram",
            },
            { ingredientId: ingredientIds.Eggs, quantity: 36, unit: "each" },
          ],
        }),
      },
    );
    expect(completed.status).toBe(200);
    const completedBody = await jsonBody<{
      count: {
        status: string;
        lines: Array<{
          ingredientName: string;
          theoretical: number;
          variance: number;
        }>;
      };
    }>(completed);
    expect(completedBody.count.status).toBe("completed");
    expect(
      completedBody.count.lines.find((line) => line.ingredientName === "Flour"),
    ).toMatchObject({ theoretical: 1000, variance: -50 });
    expect(
      completedBody.count.lines.find((line) => line.ingredientName === "Eggs"),
    ).toMatchObject({ theoretical: 36, variance: 0 });

    const finalStock = await jsonBody<{
      stock: Array<{ name: string; onHand: number }>;
    }>(await app.request(`${inventory}/stock`, { headers: plainHeaders }));
    expect(finalStock.stock.find((row) => row.name === "Flour")?.onHand).toBe(
      950,
    );
    expect(finalStock.stock.find((row) => row.name === "Eggs")?.onHand).toBe(36);

    const countsList = await jsonBody<{ counts: Array<{ status: string }> }>(
      await app.request(`${inventory}/counts`, { headers: plainHeaders }),
    );
    expect(countsList.counts.map((row) => row.status)).toEqual(["completed"]);
  });
});
