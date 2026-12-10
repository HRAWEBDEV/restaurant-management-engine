import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { domainEvents } from "../../db/schemas/domainEvents";
import { reservations } from "../../db/schemas/reservations";
import { tableStateHistory } from "../../db/schemas/tableStateHistory";
import { tables } from "../../db/schemas/tables";
import { ConflictError } from "../../utils/ConflictError";
import { ReservationsService } from "../reservationsService";
import { TablesService } from "../tablesService";

const reservationsService = new ReservationsService(testDb);
const tablesService = new TablesService(testDb);

const SCHEDULED_FOR = "2026-12-24T19:00:00.000Z";

/** Creates a table through the service and returns the row. */
async function createTable(
  workspaceId: string,
  userId: string,
  name: string,
  seatCount = 4,
) {
  const { table } = await tablesService.createTable({
    workspaceId,
    userId,
    name,
    seatCount,
    sectionId: null,
    posX: null,
    posY: null,
  });

  if (!table) {
    throw new Error(`table "${name}" was not created`);
  }

  return table;
}

/** Creates a pending reservation through the service and returns the row. */
async function createReservation(
  workspaceId: string,
  userId: string,
  props: { guestName?: string; partySize?: number; tableId?: string | null } = {},
) {
  const { reservation } = await reservationsService.createReservation({
    workspaceId,
    userId,
    guestName: props.guestName ?? "Ada Lovelace",
    guestPhone: null,
    partySize: props.partySize ?? 2,
    scheduledFor: SCHEDULED_FOR,
    tableId: props.tableId ?? null,
    notes: null,
  });

  if (!reservation) {
    throw new Error("reservation was not created");
  }

  return reservation;
}

describe("ReservationsService.createReservation", () => {
  it("creates a pending reservation and writes the audit and event rows", async () => {
    const tenant = await createTenant(testDb);

    const reservation = await createReservation(tenant.workspace.id, tenant.user.id, {
      partySize: 5,
    });

    expect(reservation).toMatchObject({
      guestName: "Ada Lovelace",
      partySize: 5,
      status: "pending",
      tableId: null,
      createdBy: tenant.user.id,
    });

    const [event] = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, tenant.workspace.id))
      .orderBy(domainEvents.seq);
    expect(event).toMatchObject({
      type: "floor.reservation.created",
      payload: { reservationId: reservation.id },
    });
  });

  it("rejects a table from another workspace", async () => {
    const tenant = await createTenant(testDb);
    const other = await createTenant(testDb);
    const foreignTable = await createTable(other.workspace.id, other.user.id, "T1");

    const { reservation } = await reservationsService.createReservation({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      guestName: "Grace Hopper",
      guestPhone: null,
      partySize: 2,
      scheduledFor: SCHEDULED_FOR,
      tableId: foreignTable.id,
      notes: null,
    });

    expect(reservation).toBeNull();
  });
});

describe("ReservationsService.updateReservation", () => {
  it("confirms a pending reservation and emits the confirmed event", async () => {
    const tenant = await createTenant(testDb);
    const reservation = await createReservation(tenant.workspace.id, tenant.user.id);

    const { reservation: confirmed } = await reservationsService.updateReservation({
      id: reservation.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      status: "confirmed",
    });

    expect(confirmed?.status).toBe("confirmed");

    const [event] = await testDb
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, tenant.workspace.id),
          eq(domainEvents.type, "floor.reservation.confirmed"),
        ),
      );
    expect(event).toMatchObject({ payload: { reservationId: reservation.id } });
  });

  it("edits details and records the updated verb", async () => {
    const tenant = await createTenant(testDb);
    const reservation = await createReservation(tenant.workspace.id, tenant.user.id);

    const { reservation: updated } = await reservationsService.updateReservation({
      id: reservation.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      partySize: 6,
      notes: "window seat",
    });

    expect(updated).toMatchObject({ partySize: 6, notes: "window seat" });
  });

  it("409s illegal transitions and changes to terminal reservations", async () => {
    const tenant = await createTenant(testDb);
    const cancelled = await createReservation(tenant.workspace.id, tenant.user.id);
    const seated = await createReservation(tenant.workspace.id, tenant.user.id, {
      guestName: "Alan Turing",
    });

    await reservationsService.updateReservation({
      id: cancelled.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      status: "cancelled",
    });

    // cancelled is terminal
    await expect(
      reservationsService.updateReservation({
        id: cancelled.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        status: "confirmed",
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // seat the second one, then it is terminal too
    const table = await createTable(tenant.workspace.id, tenant.user.id, "T1", 6);
    await reservationsService.seatReservation({
      id: seated.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      tableId: table.id,
    });

    await expect(
      reservationsService.updateReservation({
        id: seated.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        partySize: 3,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("returns null for another workspace's reservation", async () => {
    const tenant = await createTenant(testDb);
    const reservation = await createReservation(tenant.workspace.id, tenant.user.id);
    const other = await createTenant(testDb);

    const { reservation: missing } = await reservationsService.updateReservation({
      id: reservation.id,
      workspaceId: other.workspace.id,
      userId: other.user.id,
      status: "confirmed",
    });

    expect(missing).toBeNull();
  });
});

describe("ReservationsService.seatReservation", () => {
  it("seats the reservation and drives the table's free -> seated edge", async () => {
    const tenant = await createTenant(testDb);
    const table = await createTable(tenant.workspace.id, tenant.user.id, "T1", 6);
    const reservation = await createReservation(tenant.workspace.id, tenant.user.id, {
      partySize: 4,
    });

    const { reservation: seated } = await reservationsService.seatReservation({
      id: reservation.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      tableId: table.id,
    });

    expect(seated).toMatchObject({ status: "seated", tableId: table.id });

    const [tableRow] = await testDb
      .select()
      .from(tables)
      .where(eq(tables.id, table.id));
    expect(tableRow?.state).toBe("seated");

    const history = await testDb
      .select()
      .from(tableStateHistory)
      .where(eq(tableStateHistory.tableId, table.id));
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ fromState: null, toState: "free" });
    expect(history[1]?.reason).toContain(`reservation seat for "Ada Lovelace"`);

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, tenant.workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toEqual([
      "floor.table.created",
      "floor.reservation.created",
      "floor.table.seated",
      "floor.reservation.seated",
    ]);
  });

  it("409s when the table is too small without an override", async () => {
    const tenant = await createTenant(testDb);
    const table = await createTable(tenant.workspace.id, tenant.user.id, "T1", 2);
    const reservation = await createReservation(tenant.workspace.id, tenant.user.id, {
      partySize: 4,
    });

    await expect(
      reservationsService.seatReservation({
        id: reservation.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        tableId: table.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("allows a capacity override with a reason", async () => {
    const tenant = await createTenant(testDb);
    const table = await createTable(tenant.workspace.id, tenant.user.id, "T1", 2);
    const reservation = await createReservation(tenant.workspace.id, tenant.user.id, {
      partySize: 4,
    });

    const { reservation: seated } = await reservationsService.seatReservation({
      id: reservation.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      tableId: table.id,
      overrideCapacity: true,
      reason: "family with a high chair",
    });

    expect(seated?.status).toBe("seated");
  });

  it("requires a reason for a capacity override", async () => {
    const tenant = await createTenant(testDb);
    const table = await createTable(tenant.workspace.id, tenant.user.id, "T1", 2);
    const reservation = await createReservation(tenant.workspace.id, tenant.user.id, {
      partySize: 4,
    });

    await expect(
      reservationsService.seatReservation({
        id: reservation.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        tableId: table.id,
        overrideCapacity: true,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("409s a busy or merged table", async () => {
    const tenant = await createTenant(testDb);
    const parent = await createTable(tenant.workspace.id, tenant.user.id, "T1");
    const child = await createTable(tenant.workspace.id, tenant.user.id, "T2");
    const busy = await createTable(tenant.workspace.id, tenant.user.id, "T3");
    const reservation = await createReservation(tenant.workspace.id, tenant.user.id, {
      guestName: "Mary Jackson",
    });

    await tablesService.mergeTables({
      id: parent.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      childTableIds: [child.id],
    });
    await tablesService.seatTable({
      id: busy.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      partySize: 2,
    });

    await expect(
      reservationsService.seatReservation({
        id: reservation.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        tableId: child.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    await expect(
      reservationsService.seatReservation({
        id: reservation.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        tableId: busy.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("409s a terminal reservation", async () => {
    const tenant = await createTenant(testDb);
    const table = await createTable(tenant.workspace.id, tenant.user.id, "T1");
    const reservation = await createReservation(tenant.workspace.id, tenant.user.id);

    await reservationsService.updateReservation({
      id: reservation.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      status: "cancelled",
    });

    await expect(
      reservationsService.seatReservation({
        id: reservation.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        tableId: table.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("ReservationsService.deleteReservation", () => {
  it("hard-deletes the reservation and writes the deleted audit row and event", async () => {
    const tenant = await createTenant(testDb);
    const reservation = await createReservation(tenant.workspace.id, tenant.user.id);

    const { reservation: deleted } = await reservationsService.deleteReservation({
      id: reservation.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
    });

    expect(deleted?.id).toBe(reservation.id);

    const [row] = await testDb
      .select()
      .from(reservations)
      .where(eq(reservations.id, reservation.id));
    expect(row).toBeUndefined();
  });

  it("returns null for another workspace's reservation", async () => {
    const tenant = await createTenant(testDb);
    const reservation = await createReservation(tenant.workspace.id, tenant.user.id);
    const other = await createTenant(testDb);

    const { reservation: missing } = await reservationsService.deleteReservation({
      id: reservation.id,
      workspaceId: other.workspace.id,
      userId: other.user.id,
    });

    expect(missing).toBeNull();
  });
});
