import { describe, expect, it } from "bun:test";
import {
  insertModifierSchema,
  selectModifierSchema,
  updateModifierSchema,
} from "../modifiers";

const validRow = {
  id: "9b3a1f6e-0000-4000-8000-0000000000e1",
  modifierGroupId: "9b3a1f6e-0000-4000-8000-0000000000e2",
  name: "Extra Cheese",
  priceDelta: 100,
  position: 0,
  isActive: true,
  createdAt: new Date("2026-12-10T00:00:00.000Z"),
  updatedAt: new Date("2026-12-10T00:00:00.000Z"),
};

describe("modifiers schemas", () => {
  it("select schema accepts a full row", () => {
    const parsed = selectModifierSchema.parse(validRow);
    expect(parsed.name).toBe("Extra Cheese");
    expect(parsed.priceDelta).toBe(100);
  });

  it("insert schema accepts only client-managed fields", () => {
    const parsed = insertModifierSchema.parse({
      name: "No Onions",
      priceDelta: -50,
      isActive: false,
    });
    expect(parsed).toEqual({
      name: "No Onions",
      priceDelta: -50,
      isActive: false,
    });
  });

  it("insert schema strips server-managed fields", () => {
    const parsed = insertModifierSchema.parse(validRow);
    expect(parsed).toEqual({
      name: "Extra Cheese",
      priceDelta: 100,
      isActive: true,
    });
  });

  it("insert schema requires a name and an integer delta", () => {
    expect(insertModifierSchema.safeParse({ priceDelta: 0 }).success).toBe(
      false,
    );
    expect(
      insertModifierSchema.safeParse({ name: "X", priceDelta: 1.5 }).success,
    ).toBe(false);
  });

  it("update schema only accepts name, priceDelta, and isActive", () => {
    const parsed = updateModifierSchema.parse({
      name: "Double Cheese",
      priceDelta: 200,
      isActive: true,
    });
    expect(parsed).toEqual({
      name: "Double Cheese",
      priceDelta: 200,
      isActive: true,
    });
  });

  it("update schema strips fields outside its pick list", () => {
    const parsed = updateModifierSchema.parse({
      name: "Extra Cheese",
      position: 5,
      modifierGroupId: validRow.modifierGroupId,
    });
    expect(parsed).toEqual({ name: "Extra Cheese" });
  });
});
