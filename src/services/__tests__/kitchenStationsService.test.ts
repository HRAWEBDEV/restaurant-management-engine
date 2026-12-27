import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import {
  createTestOrganization,
  createTestUser,
  createTestWorkspace,
} from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { kitchenStations } from "../../db/schemas/kitchenStations";
import { ConflictError } from "../../utils/ConflictError";
import { KitchenStationsService } from "../kitchenStationsService";

const kitchenStationsService = new KitchenStationsService(testDb);

/** Creates a workspace and returns everything the tests need. */
async function createWorkspace() {
  const owner = await createTestUser(testDb, { name: "Hamid" });
  const { organization } = await createTestOrganization(testDb, owner.id);
  const workspace = await createTestWorkspace(testDb, organization.id, owner.id);

  return { owner, organization, workspace };
}

async function createStation(
  workspaceId: string,
  userId: string,
  name: string,
) {
  const { station } = await kitchenStationsService.createStation({
    workspaceId,
    userId,
    name,
  });

  if (!station) {
    throw new Error(`station "${name}" was not created`);
  }

  return station;
}

describe("KitchenStationsService.createStation", () => {
  it("creates the station appended to the end and writes the audit and event rows", async () => {
    const { owner, organization, workspace } = await createWorkspace();

    const first = await createStation(workspace.id, owner.id, "Grill");
    const second = await createStation(workspace.id, owner.id, "Fry");

    expect(first.position).toBe(0);
    expect(second.position).toBe(1);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, second.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      action: "created",
      entityType: "kitchen_station",
      organizationId: organization.id,
      workspaceId: workspace.id,
      actorUserId: owner.id,
      actorLabel: "Hamid",
    });

    const [event] = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    expect(event).toMatchObject({
      type: "catalog.station.created",
      payload: { stationId: first.id },
      actorUserId: owner.id,
    });
  });

  it("raises ConflictError when the name is already used in the workspace", async () => {
    const { owner, workspace } = await createWorkspace();
    await createStation(workspace.id, owner.id, "Grill");

    await expect(
      kitchenStationsService.createStation({
        workspaceId: workspace.id,
        userId: owner.id,
        name: "Grill",
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("allows the same name in another workspace", async () => {
    const { owner, workspace } = await createWorkspace();
    await createStation(workspace.id, owner.id, "Grill");

    const other = await createWorkspace();
    const station = await createStation(other.workspace.id, owner.id, "Grill");

    expect(station.workspaceId).toBe(other.workspace.id);
  });

  it("returns null when the workspace does not exist", async () => {
    const owner = await createTestUser(testDb);

    const { station } = await kitchenStationsService.createStation({
      workspaceId: "00000000-0000-4000-8000-000000000001",
      userId: owner.id,
      name: "Nowhere",
    });

    expect(station).toBeNull();
  });
});

describe("KitchenStationsService.getKitchenStations", () => {
  it("lists the workspace's stations in position order only", async () => {
    const { owner, workspace } = await createWorkspace();
    const grill = await createStation(workspace.id, owner.id, "Grill");
    const fry = await createStation(workspace.id, owner.id, "Fry");
    const other = await createWorkspace();
    await createStation(other.workspace.id, other.owner.id, "Foreign");

    const { stations } = await kitchenStationsService.getKitchenStations({
      filters: { workspaceId: workspace.id },
    });

    expect(stations.map((station) => station.id)).toEqual([grill.id, fry.id]);
  });
});

describe("KitchenStationsService.updateStation", () => {
  it("renames and writes the audit diff", async () => {
    const { owner, workspace } = await createWorkspace();
    const station = await createStation(workspace.id, owner.id, "Grill");

    const { station: updated } = await kitchenStationsService.updateStation({
      id: station.id,
      workspaceId: workspace.id,
      name: "Charcoal Grill",
      userId: owner.id,
    });

    expect(updated?.name).toBe("Charcoal Grill");

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, station.id),
          eq(activityLogs.action, "updated"),
        ),
      );
    expect(log).toMatchObject({
      action: "updated",
      entityType: "kitchen_station",
      changes: { name: { from: "Grill", to: "Charcoal Grill" } },
    });
  });

  it("returns the current row without an audit row on a no-change request", async () => {
    const { owner, workspace } = await createWorkspace();
    const station = await createStation(workspace.id, owner.id, "Grill");

    const { station: unchanged } = await kitchenStationsService.updateStation({
      id: station.id,
      workspaceId: workspace.id,
      name: "Grill",
      userId: owner.id,
    });

    expect(unchanged?.id).toBe(station.id);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, station.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]?.action).toBe("created");
  });

  it("raises ConflictError when renaming to a used name", async () => {
    const { owner, workspace } = await createWorkspace();
    await createStation(workspace.id, owner.id, "Grill");
    const fry = await createStation(workspace.id, owner.id, "Fry");

    await expect(
      kitchenStationsService.updateStation({
        id: fry.id,
        workspaceId: workspace.id,
        name: "Grill",
        userId: owner.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("returns null for another workspace's station", async () => {
    const { owner, workspace } = await createWorkspace();
    const station = await createStation(workspace.id, owner.id, "Grill");
    const other = await createWorkspace();

    const { station: missing } = await kitchenStationsService.updateStation({
      id: station.id,
      workspaceId: other.workspace.id,
      name: "Renamed",
      userId: other.owner.id,
    });

    expect(missing).toBeNull();
  });
});

describe("KitchenStationsService.deleteStation", () => {
  it("hard-deletes and writes the audit row", async () => {
    const { owner, workspace } = await createWorkspace();
    const station = await createStation(workspace.id, owner.id, "Grill");

    const { station: deleted } = await kitchenStationsService.deleteStation({
      id: station.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    expect(deleted?.id).toBe(station.id);

    const [row] = await testDb
      .select()
      .from(kitchenStations)
      .where(eq(kitchenStations.id, station.id));
    expect(row).toBeUndefined();

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, station.id),
          eq(activityLogs.action, "deleted"),
        ),
      );
    expect(log).toMatchObject({
      action: "deleted",
      entityType: "kitchen_station",
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toEqual([
      "catalog.station.created",
      "catalog.station.deleted",
    ]);
  });

  it("returns null for another workspace's station", async () => {
    const { owner, workspace } = await createWorkspace();
    const station = await createStation(workspace.id, owner.id, "Grill");
    const other = await createWorkspace();

    const { station: missing } = await kitchenStationsService.deleteStation({
      id: station.id,
      workspaceId: other.workspace.id,
      userId: other.owner.id,
    });

    expect(missing).toBeNull();

    const [stillThere] = await testDb
      .select()
      .from(kitchenStations)
      .where(eq(kitchenStations.id, station.id));
    expect(stillThere?.id).toBe(station.id);
  });
});

describe("KitchenStationsService.reorderStations", () => {
  it("rewrites positions from the full ordered list and audits only moves", async () => {
    const { owner, workspace } = await createWorkspace();
    const grill = await createStation(workspace.id, owner.id, "Grill");
    const fry = await createStation(workspace.id, owner.id, "Fry");
    const expo = await createStation(workspace.id, owner.id, "Expo");

    const { stations: reordered } = await kitchenStationsService.reorderStations({
      workspaceId: workspace.id,
      userId: owner.id,
      stationIds: [expo.id, fry.id, grill.id],
    });

    expect(reordered.map((station) => station.name)).toEqual([
      "Expo",
      "Fry",
      "Grill",
    ]);
    expect(reordered.map((station) => station.position)).toEqual([0, 1, 2]);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.workspaceId, workspace.id));
    const reorderLogs = logs.filter((log) =>
      log.summary.includes("reordered station"),
    );
    expect(reorderLogs).toHaveLength(2);
    expect(reorderLogs.map((log) => log.entityId).sort()).toEqual(
      [expo.id, grill.id].sort(),
    );
  });

  it("raises ConflictError when the list does not match the workspace's stations", async () => {
    const { owner, workspace } = await createWorkspace();
    const grill = await createStation(workspace.id, owner.id, "Grill");
    const fry = await createStation(workspace.id, owner.id, "Fry");

    await expect(
      kitchenStationsService.reorderStations({
        workspaceId: workspace.id,
        userId: owner.id,
        stationIds: [grill.id],
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    const other = await createWorkspace();
    const foreign = await createStation(
      other.workspace.id,
      other.owner.id,
      "Foreign",
    );

    await expect(
      kitchenStationsService.reorderStations({
        workspaceId: workspace.id,
        userId: owner.id,
        stationIds: [grill.id, fry.id, foreign.id],
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("rolls back the reorder and its audit rows when the transaction fails", async () => {
    const { owner, workspace } = await createWorkspace();
    const grill = await createStation(workspace.id, owner.id, "Grill");
    const fry = await createStation(workspace.id, owner.id, "Fry");

    await expect(
      testDb.transaction(async (tx) => {
        await new KitchenStationsService(tx).reorderStations({
          workspaceId: workspace.id,
          userId: owner.id,
          stationIds: [fry.id, grill.id],
        });

        throw new Error("rollback");
      }),
    ).rejects.toMatchObject({ message: "rollback" });

    const rows = await testDb
      .select()
      .from(kitchenStations)
      .where(eq(kitchenStations.workspaceId, workspace.id));
    expect(rows.find((row) => row.id === grill.id)?.position).toBe(0);
    expect(rows.find((row) => row.id === fry.id)?.position).toBe(1);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.workspaceId, workspace.id),
          eq(activityLogs.entityType, "kitchen_station"),
        ),
      );
    expect(logs.filter((log) => log.summary.includes("reordered"))).toHaveLength(
      0,
    );
  });

  it("writes one updated event per moved station", async () => {
    const { owner, workspace } = await createWorkspace();
    const grill = await createStation(workspace.id, owner.id, "Grill");
    const fry = await createStation(workspace.id, owner.id, "Fry");

    await kitchenStationsService.reorderStations({
      workspaceId: workspace.id,
      userId: owner.id,
      stationIds: [fry.id, grill.id],
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);

    // The reorder swaps both stations (0 <-> 1), so each writes its own
    // updated event, mirroring its audit row.
    expect(events.map((event) => event.type)).toEqual([
      "catalog.station.created",
      "catalog.station.created",
      "catalog.station.updated",
      "catalog.station.updated",
    ]);
    expect(events[2]?.payload).toEqual({ stationId: grill.id });
    expect(events[3]?.payload).toEqual({ stationId: fry.id });
  });
});
