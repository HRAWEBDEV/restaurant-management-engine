import { describe, expect, it } from "bun:test";
import {
  insertMenuItemSchema,
  selectMenuItemSchema,
  updateMenuItemSchema,
} from "../menuItems";

const validRow = {
  id: "9b3a1f6e-0000-4000-8000-0000000000b1",
  workspaceId: "9b3a1f6e-0000-4000-8000-0000000000b2",
  categoryId: null,
  name: "Margherita",
  description: "Tomato, mozzarella, basil",
  image: null,
  basePrice: 1250,
  taxClassId: null,
  stationId: null,
  isActive: true,
  isSoldOut: false,
  soldOutUntil: null,
  position: 0,
  createdAt: new Date("2026-12-10T00:00:00.000Z"),
  updatedAt: new Date("2026-12-10T00:00:00.000Z"),
};

describe("menu items schemas", () => {
  it("select schema accepts a full row", () => {
    const parsed = selectMenuItemSchema.parse(validRow);
    expect(parsed.name).toBe("Margherita");
    expect(parsed.basePrice).toBe(1250);
    expect(parsed.isSoldOut).toBe(false);
  });

  it("insert schema accepts only client-managed fields", () => {
    const parsed = insertMenuItemSchema.parse({
      name: "Cola",
      basePrice: 250,
      categoryId: null,
      description: null,
    });
    expect(parsed).toEqual({
      name: "Cola",
      basePrice: 250,
      categoryId: null,
      description: null,
    });
  });

  it("insert schema strips server-managed fields", () => {
    const parsed = insertMenuItemSchema.parse(validRow);
    expect(parsed).toEqual({
      name: "Margherita",
      description: "Tomato, mozzarella, basil",
      categoryId: null,
      basePrice: 1250,
      taxClassId: null,
      stationId: null,
    });
  });

  it("insert schema requires a name and an integer base price", () => {
    // The >= 0 business rule lives in the service schema; the generated
    // insert schema only carries the integer type.
    expect(insertMenuItemSchema.safeParse({ basePrice: 100 }).success).toBe(
      false,
    );
    expect(
      insertMenuItemSchema.safeParse({ name: "Cola", basePrice: 12.5 }).success,
    ).toBe(false);
  });

  it("update schema only accepts the mutable business fields", () => {
    const parsed = updateMenuItemSchema.parse({
      name: "Margherita Large",
      basePrice: 1500,
      isActive: false,
      categoryId: null,
    });
    expect(parsed).toEqual({
      name: "Margherita Large",
      basePrice: 1500,
      isActive: false,
      categoryId: null,
    });
  });

  it("update schema strips fields outside its pick list", () => {
    const parsed = updateMenuItemSchema.parse({
      name: "Margherita",
      position: 5,
      isSoldOut: true,
      workspaceId: validRow.workspaceId,
    });
    expect(parsed).toEqual({ name: "Margherita" });
  });
});
