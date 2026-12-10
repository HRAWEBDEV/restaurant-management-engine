import { describe, expect, it } from "bun:test";
import {
  insertAvailabilityWindowSchema,
  selectAvailabilityWindowSchema,
  updateAvailabilityWindowSchema,
} from "../availabilityWindows";

const validRow = {
  id: "9b3a1f6e-0000-4000-8000-0000000000a1",
  menuItemId: "9b3a1f6e-0000-4000-8000-0000000000a2",
  daysOfWeek: [1, 2, 3, 4, 5],
  startTime: "11:00:00",
  endTime: "14:00:00",
  effectiveFrom: "2026-12-10",
  effectiveUntil: null,
  createdAt: new Date("2026-12-10T00:00:00.000Z"),
  updatedAt: new Date("2026-12-10T00:00:00.000Z"),
};

describe("availability windows schemas", () => {
  it("select schema accepts a full row", () => {
    const parsed = selectAvailabilityWindowSchema.parse(validRow);
    expect(parsed.daysOfWeek).toEqual([1, 2, 3, 4, 5]);
    expect(parsed.startTime).toBe("11:00:00");
    expect(parsed.effectiveUntil).toBeNull();
  });

  it("insert schema accepts only client-managed fields", () => {
    const parsed = insertAvailabilityWindowSchema.parse({
      daysOfWeek: [0],
      startTime: "22:00:00",
      endTime: "02:00:00",
    });
    // Omitted nullable columns stay omitted in the output (the DB defaults
    // them); the schema never invents values.
    expect(parsed).toEqual({
      daysOfWeek: [0],
      startTime: "22:00:00",
      endTime: "02:00:00",
    });
  });

  it("insert schema strips server-managed fields", () => {
    const parsed = insertAvailabilityWindowSchema.parse(validRow);
    expect(parsed).toEqual({
      daysOfWeek: [1, 2, 3, 4, 5],
      startTime: "11:00:00",
      endTime: "14:00:00",
      effectiveFrom: "2026-12-10",
      effectiveUntil: null,
    });
  });

  it("insert schema requires the window fields", () => {
    expect(
      insertAvailabilityWindowSchema.safeParse({ daysOfWeek: [0] }).success,
    ).toBe(false);
    expect(
      insertAvailabilityWindowSchema.safeParse({
        daysOfWeek: [0],
        startTime: "11:00:00",
      }).success,
    ).toBe(false);
  });

  it("update schema accepts the mutable window fields", () => {
    const parsed = updateAvailabilityWindowSchema.parse({
      daysOfWeek: [6],
      startTime: "09:00:00",
      endTime: "12:00:00",
    });
    expect(parsed).toEqual({
      daysOfWeek: [6],
      startTime: "09:00:00",
      endTime: "12:00:00",
    });
  });

  it("update schema strips fields outside its pick list", () => {
    const parsed = updateAvailabilityWindowSchema.parse({
      daysOfWeek: [6],
      menuItemId: validRow.menuItemId,
    });
    expect(parsed).toEqual({ daysOfWeek: [6] });
  });
});
