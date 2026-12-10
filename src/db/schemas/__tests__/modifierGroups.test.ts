import { describe, expect, it } from "bun:test";
import {
  insertModifierGroupSchema,
  selectModifierGroupSchema,
  updateModifierGroupSchema,
} from "../modifierGroups";

const validRow = {
  id: "9b3a1f6e-0000-4000-8000-0000000000d1",
  workspaceId: "9b3a1f6e-0000-4000-8000-0000000000d2",
  name: "Toppings",
  minSelects: 0,
  maxSelects: 5,
  isActive: true,
  createdAt: new Date("2026-12-10T00:00:00.000Z"),
  updatedAt: new Date("2026-12-10T00:00:00.000Z"),
};

describe("modifier groups schemas", () => {
  it("select schema accepts a full row", () => {
    const parsed = selectModifierGroupSchema.parse(validRow);
    expect(parsed.name).toBe("Toppings");
    expect(parsed.minSelects).toBe(0);
    expect(parsed.maxSelects).toBe(5);
  });

  it("insert schema accepts only client-managed fields", () => {
    const parsed = insertModifierGroupSchema.parse({
      name: "Toppings",
      minSelects: 1,
      maxSelects: null,
    });
    expect(parsed).toEqual({ name: "Toppings", minSelects: 1, maxSelects: null });
  });

  it("insert schema strips server-managed fields", () => {
    const parsed = insertModifierGroupSchema.parse(validRow);
    expect(parsed).toEqual({
      name: "Toppings",
      minSelects: 0,
      maxSelects: 5,
    });
  });

  it("insert schema requires a name", () => {
    // The minSelects >= 0 rule lives in the service schema (route-tested);
    // the generated insert schema only carries the integer type.
    expect(insertModifierGroupSchema.safeParse({ minSelects: 0 }).success).toBe(
      false,
    );
  });

  it("update schema only accepts the mutable fields", () => {
    const parsed = updateModifierGroupSchema.parse({
      name: "Extras",
      minSelects: 1,
      maxSelects: null,
      isActive: false,
    });
    expect(parsed).toEqual({
      name: "Extras",
      minSelects: 1,
      maxSelects: null,
      isActive: false,
    });
  });

  it("update schema strips fields outside its pick list", () => {
    const parsed = updateModifierGroupSchema.parse({
      name: "Toppings",
      workspaceId: validRow.workspaceId,
    });
    expect(parsed).toEqual({ name: "Toppings" });
  });
});
