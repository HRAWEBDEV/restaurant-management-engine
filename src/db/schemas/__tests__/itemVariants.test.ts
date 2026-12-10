import { describe, expect, it } from "bun:test";
import {
  insertItemVariantSchema,
  selectItemVariantSchema,
  updateItemVariantSchema,
} from "../itemVariants";

const validRow = {
  id: "9b3a1f6e-0000-4000-8000-0000000000c1",
  menuItemId: "9b3a1f6e-0000-4000-8000-0000000000c2",
  name: "Large",
  priceDelta: 200,
  isDefault: false,
  position: 0,
  createdAt: new Date("2026-12-10T00:00:00.000Z"),
  updatedAt: new Date("2026-12-10T00:00:00.000Z"),
};

describe("item variants schemas", () => {
  it("select schema accepts a full row", () => {
    const parsed = selectItemVariantSchema.parse(validRow);
    expect(parsed.name).toBe("Large");
    expect(parsed.priceDelta).toBe(200);
    expect(parsed.isDefault).toBe(false);
  });

  it("insert schema accepts only client-managed fields", () => {
    const parsed = insertItemVariantSchema.parse({
      name: "Large",
      priceDelta: 200,
      isDefault: true,
    });
    expect(parsed).toEqual({ name: "Large", priceDelta: 200, isDefault: true });
  });

  it("insert schema strips server-managed fields", () => {
    const parsed = insertItemVariantSchema.parse(validRow);
    expect(parsed).toEqual({
      name: "Large",
      priceDelta: 200,
      isDefault: false,
    });
  });

  it("insert schema requires a name and an integer price delta", () => {
    expect(insertItemVariantSchema.safeParse({ priceDelta: 0 }).success).toBe(
      false,
    );
    expect(
      insertItemVariantSchema.safeParse({ name: "Large", priceDelta: 2.5 })
        .success,
    ).toBe(false);
  });

  it("update schema only accepts name, priceDelta, and isDefault", () => {
    const parsed = updateItemVariantSchema.parse({
      name: "Extra Large",
      priceDelta: 400,
      isDefault: true,
    });
    expect(parsed).toEqual({
      name: "Extra Large",
      priceDelta: 400,
      isDefault: true,
    });
  });

  it("update schema strips fields outside its pick list", () => {
    const parsed = updateItemVariantSchema.parse({
      name: "Large",
      position: 5,
      menuItemId: validRow.menuItemId,
    });
    expect(parsed).toEqual({ name: "Large" });
  });
});
