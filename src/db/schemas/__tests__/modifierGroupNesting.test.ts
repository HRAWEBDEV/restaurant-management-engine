import { describe, expect, it } from "bun:test";
import {
  insertModifierGroupNestingSchema,
  selectModifierGroupNestingSchema,
} from "../modifierGroupNesting";

const validRow = {
  id: "9b3a1f6e-0000-4000-8000-0000000000a1",
  parentGroupId: "9b3a1f6e-0000-4000-8000-0000000000a2",
  childGroupId: "9b3a1f6e-0000-4000-8000-0000000000a3",
  position: 0,
  createdAt: new Date("2026-12-10T00:00:00.000Z"),
  updatedAt: new Date("2026-12-10T00:00:00.000Z"),
};

describe("modifier group nesting schemas", () => {
  it("select schema accepts a full row", () => {
    const parsed = selectModifierGroupNestingSchema.parse(validRow);
    expect(parsed.parentGroupId).toBe(validRow.parentGroupId);
    expect(parsed.position).toBe(0);
  });

  it("insert schema has no client-managed fields left (ids and position are server-set)", () => {
    const parsed = insertModifierGroupNestingSchema.parse(validRow);
    expect(parsed).toEqual({});
  });
});
