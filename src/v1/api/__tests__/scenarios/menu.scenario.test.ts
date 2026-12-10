import { afterEach, describe, expect, it } from "bun:test";
import {
  app,
  assetTracker,
  createOrganizationAccount,
  jsonBody,
  jsonHeaders,
  pngFile,
  signUpPersona,
  tenantHeaders,
} from "./helpers";

/**
 * Journey 3 — building the menu. The owner sets up the catalog backbone
 * (categories, tax classes, kitchen stations), builds a dish with an image,
 * sizes, modifier groups (with nesting and an attachment to the item) and an
 * availability window, 86s the dish and sees it disappear from the POS menu,
 * restocks it, and archives a dessert. Ends on the composite menu read.
 */

const savedAssets = assetTracker();

afterEach(async () => {
  await savedAssets.flush();
});

describe("scenario: building the menu", () => {
  it("configures the catalog, builds a dish, and publishes the POS menu", async () => {
    const owner = await signUpPersona();
    const account = await createOrganizationAccount(owner.cookie);
    const organizationId = account.organization.id;
    const workspaceId = account.workspace.id;
    const baseHeaders = {
      ...jsonHeaders(),
      cookie: owner.cookie,
      ...tenantHeaders(organizationId, workspaceId),
    };
    const plainHeaders = {
      cookie: owner.cookie,
      ...tenantHeaders(organizationId, workspaceId),
    };

    // Catalog backbone: three categories.
    for (const name of ["Starters", "Mains", "Drinks"]) {
      const created = await app.request("/api/v1/workspace/catalog/categories", {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ name }),
      });
      expect(created.status).toBe(201);
    }
    const duplicate = await app.request("/api/v1/workspace/catalog/categories", {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ name: "Starters" }),
    });
    expect(duplicate.status).toBe(409);

    const categoriesList = await jsonBody<{
      categories: Array<{ id: string; name: string; position: number }>;
    }>(
      await app.request("/api/v1/workspace/catalog/categories", {
        headers: plainHeaders,
      }),
    );
    expect(categoriesList.categories.map((category) => category.name)).toEqual([
      "Starters",
      "Mains",
      "Drinks",
    ]);

    const starters = categoriesList.categories[0] as { id: string };
    const mains = categoriesList.categories[1] as { id: string };
    const drinks = categoriesList.categories[2] as { id: string };

    const renamed = await app.request(
      `/api/v1/workspace/catalog/categories/${starters.id}`,
      {
        method: "PATCH",
        headers: baseHeaders,
        body: JSON.stringify({ name: "Appetizers" }),
      },
    );
    expect(renamed.status).toBe(200);

    const reordered = await app.request(
      "/api/v1/workspace/catalog/categories/reorder",
      {
        method: "PATCH",
        headers: baseHeaders,
        body: JSON.stringify({
          categoryIds: [mains.id, starters.id, drinks.id],
        }),
      },
    );
    expect(reordered.status).toBe(200);
    const reorderedBody = await jsonBody<{
      categories: Array<{ id: string; position: number }>;
    }>(reordered);
    expect(reorderedBody.categories.map((category) => category.position)).toEqual([
      0, 1, 2,
    ]);

    // Tax classes: the first one is the default, the second gets promoted,
    // and the stale one is deleted.
    const standardTax = await app.request("/api/v1/workspace/catalog/tax-classes", {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ name: "VAT 8.25%", rate: 825 }),
    });
    expect(standardTax.status).toBe(201);
    expect(
      (await jsonBody<{ taxClass: { isDefault: boolean } }>(standardTax)).taxClass
        .isDefault,
    ).toBe(true);

    const reducedTax = await app.request("/api/v1/workspace/catalog/tax-classes", {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ name: "VAT 5%", rate: 500 }),
    });
    expect(reducedTax.status).toBe(201);
    const reducedTaxId = (
      await jsonBody<{ taxClass: { id: string } }>(reducedTax)
    ).taxClass.id;

    const promoted = await app.request(
      `/api/v1/workspace/catalog/tax-classes/${reducedTaxId}`,
      {
        method: "PATCH",
        headers: baseHeaders,
        body: JSON.stringify({ isDefault: true }),
      },
    );
    expect(promoted.status).toBe(200);

    const standardTaxList = await jsonBody<{
      taxClasses: Array<{ id: string; isDefault: boolean }>;
    }>(
      await app.request("/api/v1/workspace/catalog/tax-classes", {
        headers: plainHeaders,
      }),
    );
    const standardTaxId = standardTaxList.taxClasses.find(
      (taxClass) => !taxClass.isDefault,
    )?.id;
    expect(standardTaxId).toBeTruthy();
    const removedTax = await app.request(
      `/api/v1/workspace/catalog/tax-classes/${standardTaxId}`,
      { method: "DELETE", headers: plainHeaders },
    );
    expect(removedTax.status).toBe(200);

    // Kitchen stations.
    for (const name of ["Grill", "Fry"]) {
      const created = await app.request("/api/v1/workspace/catalog/stations", {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ name }),
      });
      expect(created.status).toBe(201);
    }
    const stationsList = await jsonBody<{
      stations: Array<{ id: string; name: string }>;
    }>(
      await app.request("/api/v1/workspace/catalog/stations", {
        headers: plainHeaders,
      }),
    );
    expect(stationsList.stations).toHaveLength(2);
    const grillStation = stationsList.stations.find(
      (station) => station.name === "Grill",
    );
    expect(grillStation).toBeTruthy();
    const renamedStation = await app.request(
      `/api/v1/workspace/catalog/stations/${grillStation?.id}`,
      {
        method: "PATCH",
        headers: baseHeaders,
        body: JSON.stringify({ name: "Charcoal Grill" }),
      },
    );
    expect(renamedStation.status).toBe(200);

    // The dish: created, priced, photographed, and renamed.
    const margherita = await app.request("/api/v1/workspace/catalog/items", {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        name: "Margherita",
        basePrice: 1200,
        categoryId: mains.id,
      }),
    });
    expect(margherita.status).toBe(201);
    const itemId = (await jsonBody<{ item: { id: string } }>(margherita)).item.id;

    const itemRead = await app.request(`/api/v1/workspace/catalog/items/${itemId}`, {
      headers: plainHeaders,
    });
    expect(itemRead.status).toBe(200);
    expect((await jsonBody<{ item: { name: string } }>(itemRead)).item.name).toBe(
      "Margherita",
    );

    const itemImageForm = new FormData();
    itemImageForm.append("image", pngFile("margherita.png"), "margherita.png");
    const itemImage = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/image`,
      { method: "PUT", headers: plainHeaders, body: itemImageForm },
    );
    expect(itemImage.status).toBe(200);
    const itemImageBody = await jsonBody<{ item: { image: string } }>(itemImage);
    savedAssets.track(itemImageBody.item.image);
    expect(
      await Bun.file(`static/${itemImageBody.item.image}`).exists(),
    ).toBe(true);

    const retitled = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}`,
      {
        method: "PATCH",
        headers: baseHeaders,
        body: JSON.stringify({ name: "Margherita Classica", basePrice: 1300 }),
      },
    );
    expect(retitled.status).toBe(200);
    expect(
      (await jsonBody<{ item: { basePrice: number } }>(retitled)).item.basePrice,
    ).toBe(1300);

    // Sizes: the first variant is the default, the second costs extra.
    const regular = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ name: "Regular", priceDelta: 0 }),
      },
    );
    expect(regular.status).toBe(201);
    expect(
      (await jsonBody<{ variant: { isDefault: boolean } }>(regular)).variant
        .isDefault,
    ).toBe(true);

    const large = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ name: "Large", priceDelta: 200 }),
      },
    );
    expect(large.status).toBe(201);
    const largeId = (await jsonBody<{ variant: { id: string } }>(large)).variant.id;

    const resized = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/variants/${largeId}`,
      {
        method: "PATCH",
        headers: baseHeaders,
        body: JSON.stringify({ name: "Extra Large", priceDelta: 400 }),
      },
    );
    expect(resized.status).toBe(200);

    const variantsList = await jsonBody<{
      variants: Array<{ name: string }>;
    }>(
      await app.request(`/api/v1/workspace/catalog/items/${itemId}/variants`, {
        headers: plainHeaders,
      }),
    );
    expect(variantsList.variants.map((variant) => variant.name)).toEqual([
      "Regular",
      "Extra Large",
    ]);

    // Modifier groups with options; one group nests under the other and is
    // then unnested; the toppings group is attached to the dish.
    for (const [name, minSelects, maxSelects] of [
      ["Toppings", 0, 5],
      ["Sauces", 0, 2],
    ] as const) {
      const created = await app.request(
        "/api/v1/workspace/catalog/modifier-groups",
        {
          method: "POST",
          headers: baseHeaders,
          body: JSON.stringify({ name, minSelects, maxSelects }),
        },
      );
      expect(created.status).toBe(201);
    }

    const groupsList = await jsonBody<{
      modifierGroups: Array<{ id: string; name: string }>;
    }>(
      await app.request("/api/v1/workspace/catalog/modifier-groups", {
        headers: plainHeaders,
      }),
    );
    const toppingsGroup = groupsList.modifierGroups.find(
      (group) => group.name === "Toppings",
    );
    const saucesGroup = groupsList.modifierGroups.find(
      (group) => group.name === "Sauces",
    );
    expect(toppingsGroup).toBeTruthy();
    expect(saucesGroup).toBeTruthy();
    if (!toppingsGroup || !saucesGroup) {
      throw new Error("modifier groups were not created");
    }

    for (const [name, priceDelta] of [
      ["Extra Cheese", 100],
      ["No Onions", -50],
    ] as const) {
      const created = await app.request(
        `/api/v1/workspace/catalog/modifier-groups/${toppingsGroup.id}/modifiers`,
        {
          method: "POST",
          headers: baseHeaders,
          body: JSON.stringify({ name, priceDelta }),
        },
      );
      expect(created.status).toBe(201);
    }

    const modifiersList = await jsonBody<{
      modifiers: Array<{ id: string; name: string; priceDelta: number }>;
    }>(
      await app.request(
        `/api/v1/workspace/catalog/modifier-groups/${toppingsGroup.id}/modifiers`,
        { headers: plainHeaders },
      ),
    );
    expect(modifiersList.modifiers).toHaveLength(2);
    const noOnions = modifiersList.modifiers.find(
      (modifier) => modifier.name === "No Onions",
    );
    const repriced = await app.request(
      `/api/v1/workspace/catalog/modifier-groups/${toppingsGroup.id}/modifiers/${noOnions?.id}`,
      {
        method: "PATCH",
        headers: baseHeaders,
        body: JSON.stringify({ priceDelta: -75 }),
      },
    );
    expect(repriced.status).toBe(200);

    const nested = await app.request(
      `/api/v1/workspace/catalog/modifier-groups/${toppingsGroup.id}/children`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ childGroupId: saucesGroup.id }),
      },
    );
    expect(nested.status).toBe(201);
    const childrenList = await jsonBody<{
      children: Array<{ group: { id: string } }>;
    }>(
      await app.request(
        `/api/v1/workspace/catalog/modifier-groups/${toppingsGroup.id}/children`,
        { headers: plainHeaders },
      ),
    );
    expect(childrenList.children.map((child) => child.group.id)).toEqual([
      saucesGroup.id,
    ]);
    const unnested = await app.request(
      `/api/v1/workspace/catalog/modifier-groups/${toppingsGroup.id}/children/${saucesGroup.id}`,
      { method: "DELETE", headers: plainHeaders },
    );
    expect(unnested.status).toBe(200);

    const attached = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/modifier-groups`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ modifierGroupId: toppingsGroup.id }),
      },
    );
    expect(attached.status).toBe(201);
    const attachedTwice = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/modifier-groups`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ modifierGroupId: toppingsGroup.id }),
      },
    );
    expect(attachedTwice.status).toBe(409);
    const attachmentsList = await jsonBody<{
      attachments: Array<{ group: { id: string } }>;
    }>(
      await app.request(`/api/v1/workspace/catalog/items/${itemId}/modifier-groups`, {
        headers: plainHeaders,
      }),
    );
    expect(attachmentsList.attachments.map((row) => row.group.id)).toEqual([
      toppingsGroup.id,
    ]);

    // The dish is available on weekday lunches.
    const windowCreated = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/availability`,
      {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({
          daysOfWeek: [1, 2, 3, 4, 5],
          startTime: "11:00",
          endTime: "14:00",
        }),
      },
    );
    expect(windowCreated.status).toBe(201);
    const windowsList = await jsonBody<{ windows: Array<{ id: string }> }>(
      await app.request(
        `/api/v1/workspace/catalog/items/${itemId}/availability`,
        { headers: plainHeaders },
      ),
    );
    expect(windowsList.windows).toHaveLength(1);

    // 86 the dish: it vanishes from the POS menu, then comes back.
    const soldOut = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/sold-out`,
      { method: "POST", headers: baseHeaders, body: JSON.stringify({}) },
    );
    expect(soldOut.status).toBe(200);
    expect(
      (await jsonBody<{ item: { isSoldOut: boolean } }>(soldOut)).item.isSoldOut,
    ).toBe(true);

    const menuWhileOut = await jsonBody<{
      menu: {
        currency: string;
        categories: Array<{ name: string; items: Array<{ name: string }> }>;
      };
    }>(
      await app.request("/api/v1/workspace/catalog/menu", { headers: plainHeaders }),
    );
    expect(menuWhileOut.menu.currency).toBe("USD");
    expect(
      menuWhileOut.menu.categories.some((category) =>
        category.items.some((item) => item.name === "Margherita Classica"),
      ),
    ).toBe(false);

    const restocked = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/sold-out`,
      { method: "DELETE", headers: plainHeaders },
    );
    expect(restocked.status).toBe(200);

    // The lunch-only window keeps the dish off the live menu outside those
    // hours, so the owner clears it for the all-day menu.
    const clearedWindow = await app.request(
      `/api/v1/workspace/catalog/items/${itemId}/availability/${windowsList.windows[0]?.id}`,
      { method: "DELETE", headers: plainHeaders },
    );
    expect(clearedWindow.status).toBe(200);

    // The dessert is archived instead of deleted.
    const dessert = await app.request("/api/v1/workspace/catalog/items", {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ name: "Tiramisu", basePrice: 800 }),
    });
    expect(dessert.status).toBe(201);
    const dessertId = (await jsonBody<{ item: { id: string } }>(dessert)).item.id;
    const archived = await app.request(
      `/api/v1/workspace/catalog/items/${dessertId}`,
      { method: "DELETE", headers: plainHeaders },
    );
    expect(archived.status).toBe(200);
    expect(
      (await jsonBody<{ item: { isActive: boolean } }>(archived)).item.isActive,
    ).toBe(false);

    // The published POS menu carries the live dish under Mains.
    const menu = await jsonBody<{
      menu: {
        currency: string;
        generatedAt: string;
        categories: Array<{
          name: string;
          items: Array<{ name: string; basePrice: number }>;
        }>;
      };
    }>(
      await app.request("/api/v1/workspace/catalog/menu", { headers: plainHeaders }),
    );
    const mainsCategory = menu.menu.categories.find(
      (category) => category.name === "Mains",
    );
    expect(mainsCategory).toBeTruthy();
    expect(mainsCategory?.items.map((item) => item.name)).toEqual([
      "Margherita Classica",
    ]);
    expect(
      mainsCategory?.items.find((item) => item.name === "Margherita Classica")
        ?.basePrice,
    ).toBe(1300);
  });
});
