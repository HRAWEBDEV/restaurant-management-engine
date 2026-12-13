import { describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { testDb } from "../../__tests__/helpers/db";
import { createTenant } from "../../__tests__/helpers/factories";
import { unitConversions } from "../../schemas/unitConversions";
import { resolveConversionFactor } from "../../../services/inventory/unitConversions";
import {
  ingredientBaseUnits,
  unitConversionSeedRows,
} from "../unitConversions.data";
import { seedUnitConversions } from "../seedUnitConversions";

describe("unit conversion seed data", () => {
  it("declares only exact-direction rows into a base unit", () => {
    const baseUnits: string[] = [...ingredientBaseUnits];
    for (const row of unitConversionSeedRows) {
      expect(baseUnits).toContain(row.toUnit);
      expect(row.fromUnit).not.toBe(row.toUnit);
      expect(row.fromUnit.length).toBeLessThanOrEqual(50);
    }
  });

  it("has positive factors that fit numeric(18, 8) without rounding", () => {
    for (const row of unitConversionSeedRows) {
      expect(row.factor).toBeGreaterThan(0);
      expect(row.factor).toBe(Number(row.factor.toFixed(8)));
    }
  });

  it("has no duplicate workspace pairs inside the seed", () => {
    const pairs = unitConversionSeedRows.map(
      (row) => `${row.fromUnit}->${row.toUnit}`,
    );
    expect(new Set(pairs).size).toBe(pairs.length);
  });
});

describe("seedUnitConversions", () => {
  it("inserts every seed row into the workspace and is idempotent", async () => {
    const { workspace } = await createTenant(testDb);

    const first = await seedUnitConversions(testDb, workspace.id);
    expect(first).toEqual({
      inserted: unitConversionSeedRows.length,
      skipped: 0,
      total: unitConversionSeedRows.length,
    });

    const second = await seedUnitConversions(testDb, workspace.id);
    expect(second.inserted).toBe(0);
    expect(second.skipped).toBe(unitConversionSeedRows.length);

    const rows = await testDb
      .select()
      .from(unitConversions)
      .where(eq(unitConversions.workspaceId, workspace.id));
    expect(rows).toHaveLength(unitConversionSeedRows.length);
  });

  it("seeds rows scoped to the workspace only", async () => {
    const { workspace } = await createTenant(testDb);
    const other = await createTenant(testDb);

    await seedUnitConversions(testDb, workspace.id);

    const otherRows = await testDb
      .select()
      .from(unitConversions)
      .where(eq(unitConversions.workspaceId, other.workspace.id));
    expect(otherRows).toHaveLength(0);

    const factor = await resolveConversionFactor(
      testDb,
      workspace.id,
      "kg",
      "gram",
    );
    expect(factor).toBe(1000);
  });

  it("keeps pre-existing pairs untouched on re-seed", async () => {
    const { workspace } = await createTenant(testDb);

    await testDb.insert(unitConversions).values({
      workspaceId: workspace.id,
      fromUnit: "kg",
      toUnit: "gram",
      factor: 999,
    });

    await seedUnitConversions(testDb, workspace.id);

    const [row] = await testDb
      .select()
      .from(unitConversions)
      .where(
        and(
          eq(unitConversions.workspaceId, workspace.id),
          eq(unitConversions.fromUnit, "kg"),
        ),
      );
    expect(row?.factor).toBe(999);
  });
});
