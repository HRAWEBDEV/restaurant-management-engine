import { describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { ingredients } from "../../db/schemas/ingredients";
import { unitConversions } from "../../db/schemas/unitConversions";
import { unitConversionSeedRows } from "../../db/seed/unitConversions.data";
import { ConflictError } from "../../utils/ConflictError";
import { NotFoundError } from "../../utils/NotFoundError";
import { UnitConversionsService } from "../unitConversionsService";

const unitConversionsService = new UnitConversionsService(testDb);

describe("UnitConversionsService", () => {
  it("declares a conversion and lists it with the audit row", async () => {
    const { user, workspace } = await createTenant(testDb);

    const { conversion } = await unitConversionsService.createConversion({
      workspaceId: workspace.id,
      userId: user.id,
      fromUnit: "kg",
      toUnit: "gram",
      factor: 1000,
    });

    expect(conversion?.fromUnit).toBe("kg");
    expect(conversion?.factor).toBe(1000);

    const { conversions } = await unitConversionsService.getUnitConversions({
      filters: { workspaceId: workspace.id },
    });
    expect(conversions).toHaveLength(1);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, conversion!.id));
    expect(logs[0]).toMatchObject({
      action: "created",
      entityType: "unit_conversion",
      workspaceId: workspace.id,
    });
  });

  it("raises ConflictError for an already-declared pair", async () => {
    const { user, workspace } = await createTenant(testDb);

    await unitConversionsService.createConversion({
      workspaceId: workspace.id,
      userId: user.id,
      fromUnit: "kg",
      toUnit: "gram",
      factor: 1000,
    });

    expect(
      unitConversionsService.createConversion({
        workspaceId: workspace.id,
        userId: user.id,
        fromUnit: "kg",
        toUnit: "gram",
        factor: 999,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("deletes a conversion scoped to the workspace and audits it", async () => {
    const { user, workspace } = await createTenant(testDb);
    const other = await createTenant(testDb);

    const { conversion } = await unitConversionsService.createConversion({
      workspaceId: workspace.id,
      userId: user.id,
      fromUnit: "lb",
      toUnit: "gram",
      factor: 453.592,
    });

    // A conversion of another workspace is indistinguishable from a
    // missing one.
    const foreign = await unitConversionsService.deleteConversion({
      id: conversion!.id,
      workspaceId: other.workspace.id,
      userId: other.user.id,
    });
    expect(foreign.conversion).toBeNull();

    const { conversion: deleted } = await unitConversionsService.deleteConversion(
      {
        id: conversion!.id,
        workspaceId: workspace.id,
        userId: user.id,
      },
    );
    expect(deleted?.id).toBe(conversion!.id);

    const { conversions } = await unitConversionsService.getUnitConversions({
      filters: { workspaceId: workspace.id },
    });
    expect(conversions).toHaveLength(0);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, conversion!.id));
    expect(logs.map((log) => log.action).sort()).toEqual(["created", "deleted"]);
  });

  it("writes no events (config, not operational state)", async () => {
    const { user, workspace } = await createTenant(testDb);
    await createTenant(testDb);

    const before = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id));

    const { conversion } = await unitConversionsService.createConversion({
      workspaceId: workspace.id,
      userId: user.id,
      fromUnit: "case",
      toUnit: "each",
      factor: 24,
    });
    await unitConversionsService.deleteConversion({
      id: conversion!.id,
      workspaceId: workspace.id,
      userId: user.id,
    });

    const after = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id));
    expect(after).toHaveLength(before.length);
  });
});

describe("UnitConversionsService.addSystemUnitConversions", () => {
  it("adds every system row with a per-row audit entry", async () => {
    const { user, workspace } = await createTenant(testDb);

    const result = await unitConversionsService.addSystemUnitConversions({
      workspaceId: workspace.id,
      userId: user.id,
    });

    expect(result.system).toEqual({
      added: unitConversionSeedRows.length,
      skipped: 0,
      total: unitConversionSeedRows.length,
    });

    const { conversions } = await unitConversionsService.getUnitConversions({
      filters: { workspaceId: workspace.id },
    });
    expect(conversions).toHaveLength(unitConversionSeedRows.length);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.workspaceId, workspace.id),
          eq(activityLogs.entityType, "unit_conversion"),
        ),
      );
    expect(logs).toHaveLength(unitConversionSeedRows.length);
    expect(
      logs.every(
        (log) =>
          log.action === "created" && log.entityType === "unit_conversion",
      ),
    ).toBe(true);
  });

  it("is idempotent and never rewrites an existing pair", async () => {
    const { user, workspace } = await createTenant(testDb);

    await unitConversionsService.createConversion({
      workspaceId: workspace.id,
      userId: user.id,
      fromUnit: "kg",
      toUnit: "gram",
      factor: 999,
    });

    const first = await unitConversionsService.addSystemUnitConversions({
      workspaceId: workspace.id,
      userId: user.id,
    });
    expect(first.system).toEqual({
      added: unitConversionSeedRows.length - 1,
      skipped: 1,
      total: unitConversionSeedRows.length,
    });

    const second = await unitConversionsService.addSystemUnitConversions({
      workspaceId: workspace.id,
      userId: user.id,
    });
    expect(second.system).toEqual({
      added: 0,
      skipped: unitConversionSeedRows.length,
      total: unitConversionSeedRows.length,
    });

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

  it("seeds rows scoped to the workspace only", async () => {
    const { user, workspace } = await createTenant(testDb);
    const other = await createTenant(testDb);

    await unitConversionsService.addSystemUnitConversions({
      workspaceId: workspace.id,
      userId: user.id,
    });

    const { conversions } = await unitConversionsService.getUnitConversions({
      filters: { workspaceId: other.workspace.id },
    });
    expect(conversions).toHaveLength(0);
  });

  it("returns a null system summary for a missing workspace", async () => {
    const { user } = await createTenant(testDb);

    const result = await unitConversionsService.addSystemUnitConversions({
      workspaceId: "00000000-0000-0000-0000-000000000000",
      userId: user.id,
    });
    expect(result.system).toBeNull();
  });
});
