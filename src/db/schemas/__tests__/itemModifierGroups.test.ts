import { describe, expect, it } from "bun:test";
import {
  insertItemModifierGroupSchema,
  selectItemModifierGroupSchema,
} from "../itemModifierGroups";

const validRow = {
  id: "9b3a1f6e-0000-4000-8000-0000000000f1",
  menuItemId: "9b3a1f6e-0000-4000-8000-0000000000f2",
  modifierGroupId: "9b3a1f6e-0000-4000-8000-0000000000f3",
  position: 0,
  createdAt: new Date("2026-12-10T00:00:00.000Z"),
  updatedAt: new Date("2026-12-10T00:00:00.000Z"),
};

describe("item modifier groups schemas", () => {
  it("select schema accepts a full row", () => {
    const parsed = selectItemModifierGroupSchema.parse(validRow);
    expect(parsed.menuItemId).toBe(validRow.menuItemId);
    expect(parsed.position).toBe(0);
  });

  it("insert schema has no client-managed fields left (ids and position are server-set)", () => {
    const parsed = insertItemModifierGroupSchema.parse(validRow);
    expect(parsed).toEqual({});
  });
});
