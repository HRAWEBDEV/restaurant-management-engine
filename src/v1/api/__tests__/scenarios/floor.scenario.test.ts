import { describe, expect, it } from "bun:test";
import {
  app,
  createOrganizationAccount,
  jsonBody,
  jsonHeaders,
  signUpPersona,
  tenantHeaders,
} from "./helpers";

/**
 * Journey 4 — the floor is operable. The owner lays out the dining room
 * (sections, tables, layout), seats a walk-in, walks the table state
 * machine, merges and splits tables, and runs a reservation through its
 * lifecycle to a seated table. Ends on the grid read.
 */
describe("scenario: running the floor", () => {
  it("lays out the room, seats walk-ins and a reservation, merges and splits", async () => {
    const owner = await signUpPersona();
    const account = await createOrganizationAccount(owner.cookie);
    const organizationId = account.organization.id;
    const workspaceId = account.workspace.id;
    const headers = {
      ...jsonHeaders(),
      cookie: owner.cookie,
      ...tenantHeaders(organizationId, workspaceId),
    };
    const plainHeaders = {
      cookie: owner.cookie,
      ...tenantHeaders(organizationId, workspaceId),
    };

    // Sections and tables.
    const section = await jsonBody<{ section: { id: string } }>(
      await app.request("/api/v1/workspace/floor/sections", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Main Hall" }),
      }),
    );
    expect(section.section.id).toBeTruthy();

    const tableIds: string[] = [];
    for (const [name, seatCount] of [
      ["T1", 4],
      ["T2", 4],
      ["T3", 2],
    ] as const) {
      const created = await jsonBody<{ table: { id: string; state: string } }>(
        await app.request("/api/v1/workspace/floor/tables", {
          method: "POST",
          headers,
          body: JSON.stringify({
            name,
            seatCount,
            sectionId: section.section.id,
          }),
        }),
      );
      expect(created.table.state).toBe("free");
      tableIds.push(created.table.id);
    }
    const [t1, t2, t3] = tableIds;
    if (!t1 || !t2 || !t3) {
      throw new Error("not every table was created");
    }

    // Layout save.
    const layout = await app.request("/api/v1/workspace/floor/layout", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        tables: [
          { tableId: t1, posX: 0, posY: 0 },
          { tableId: t2, posX: 100, posY: 0 },
          { tableId: t3, posX: 200, posY: 0 },
        ],
      }),
    });
    expect(layout.status).toBe(200);

    // Walk-in seat + state machine walk.
    const seated = await jsonBody<{ table: { state: string } }>(
      await app.request(`/api/v1/workspace/floor/tables/${t1}/seat`, {
        method: "POST",
        headers,
        body: JSON.stringify({ partySize: 3 }),
      }),
    );
    expect(seated.table.state).toBe("seated");

    const walkOut = await app.request(`/api/v1/workspace/floor/tables/${t1}/state`, {
      method: "POST",
      headers,
      body: JSON.stringify({ to: "free", reason: "walk-out" }),
    });
    expect(walkOut.status).toBe(200);

    // Merge T3 into T2, check the grid hides it, then split back.
    const merged = await app.request(`/api/v1/workspace/floor/tables/${t2}/merge`, {
      method: "POST",
      headers,
      body: JSON.stringify({ childTableIds: [t3] }),
    });
    expect(merged.status).toBe(200);

    const gridWhileMerged = await jsonBody<{
      sections: Array<{ tables: Array<{ id: string }> }>;
      tables: Array<{ id: string }>;
    }>(
      await app.request("/api/v1/workspace/floor", { headers: plainHeaders }),
    );
    const mergedGridIds = [
      ...gridWhileMerged.sections.flatMap((section) => section.tables),
      ...gridWhileMerged.tables,
    ].map((table) => table.id);
    expect(mergedGridIds.sort()).toEqual([t1, t2].sort());

    const split = await app.request(`/api/v1/workspace/floor/tables/${t2}/split`, {
      method: "POST",
      headers,
    });
    expect(split.status).toBe(200);

    // Reservation lifecycle: create -> confirm -> seat.
    const reservation = await jsonBody<{
      reservation: { id: string; status: string };
    }>(
      await app.request("/api/v1/workspace/floor/reservations", {
        method: "POST",
        headers,
        body: JSON.stringify({
          guestName: "Ada Lovelace",
          partySize: 3,
          scheduledFor: "2026-12-24T19:00:00.000Z",
        }),
      }),
    );
    expect(reservation.reservation.status).toBe("pending");

    const confirmed = await app.request(
      `/api/v1/workspace/floor/reservations/${reservation.reservation.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ status: "confirmed" }),
      },
    );
    expect(confirmed.status).toBe(200);

    const reservationSeated = await app.request(
      `/api/v1/workspace/floor/reservations/${reservation.reservation.id}/seat`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ tableId: t1 }),
      },
    );
    expect(reservationSeated.status).toBe(200);
    const seatedBody = await jsonBody<{
      reservation: { status: string; tableId: string | null };
    }>(reservationSeated);
    expect(seatedBody.reservation).toMatchObject({ status: "seated", tableId: t1 });

    // A small table refuses a big party; the override needs a reason.
    const smallTable = await jsonBody<{ table: { id: string } }>(
      await app.request("/api/v1/workspace/floor/tables", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "T4", seatCount: 2 }),
      }),
    );
    const latecomers = await jsonBody<{
      reservation: { id: string };
    }>(
      await app.request("/api/v1/workspace/floor/reservations", {
        method: "POST",
        headers,
        body: JSON.stringify({
          guestName: "Grace Hopper",
          partySize: 3,
          scheduledFor: "2026-12-24T20:00:00.000Z",
        }),
      }),
    );
    const blocked = await app.request(
      `/api/v1/workspace/floor/reservations/${latecomers.reservation.id}/seat`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ tableId: smallTable.table.id }),
      },
    );
    expect(blocked.status).toBe(409);

    const override = await app.request(
      `/api/v1/workspace/floor/reservations/${latecomers.reservation.id}/seat`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          tableId: smallTable.table.id,
          overrideCapacity: true,
          reason: "family with a high chair",
        }),
      },
    );
    expect(override.status).toBe(200);

    // Final grid: T1 seated (the reservation's table), T2 free, T3 free
    // after the split, T4 seated through the capacity override.
    const grid = await jsonBody<{
      sections: Array<{
        tables: Array<{ id: string; state: string }>;
      }>;
      tables: Array<{ id: string; state: string }>;
    }>(
      await app.request("/api/v1/workspace/floor", { headers: plainHeaders }),
    );
    const sectionTables = grid.sections[0]?.tables ?? [];
    expect(sectionTables.find((table) => table.id === t1)?.state).toBe("seated");
    expect(sectionTables.find((table) => table.id === t2)?.state).toBe("free");
    expect(sectionTables.find((table) => table.id === t3)?.state).toBe("free");
    expect(grid.tables.find((table) => table.id === smallTable.table.id)?.state).toBe(
      "seated",
    );
  });
});
