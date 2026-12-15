import { describe, expect, it } from "bun:test";
import {
  insertKitchenStationSchema,
  selectKitchenStationSchema,
  updateKitchenStationSchema,
} from "../kitchenStations";

const validRow = {
  id: "9b3a1f6e-0000-4000-8000-0000000000a1",
  workspaceId: "9b3a1f6e-0000-4000-8000-0000000000a2",
  name: "Grill",
  position: 0,
  createdAt: new Date("2026-12-10T00:00:00.000Z"),
  updatedAt: new Date("2026-12-10T00:00:00.000Z"),
};

describe("kitchen stations schemas", () => {
  it("select schema accepts a full row", () => {
    const parsed = selectKitchenStationSchema.parse(validRow);
    expect(parsed.name).toBe("Grill");
    expect(parsed.position).toBe(0);
  });

  it("insert schema accepts only client-managed fields and defaults the rest", () => {
    const parsed = insertKitchenStationSchema.parse({ name: "Fry" });
    expect(parsed).toEqual({ name: "Fry" });
  });

  it("insert schema strips server-managed fields", () => {
    const parsed = insertKitchenStationSchema.parse(validRow);
    expect(parsed).toEqual({ name: "Grill", position: 0 });
  });

  it("insert schema requires a name", () => {
    const result = insertKitchenStationSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("update schema only accepts the name and position", () => {
    const parsed = updateKitchenStationSchema.parse({
      name: "Saute",
      position: 5,
    });
    expect(parsed).toEqual({ name: "Saute", position: 5 });
  });

  it("update schema strips fields outside its pick list", () => {
    const parsed = updateKitchenStationSchema.parse({
      name: "Saute",
      workspaceId: validRow.workspaceId,
    });
    expect(parsed).toEqual({ name: "Saute" });
  });
});
