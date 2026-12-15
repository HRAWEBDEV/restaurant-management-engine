import { eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { kitchenTickets } from "../../db/schemas/kitchenTickets";
import { kitchenTicketItems } from "../../db/schemas/kitchenTicketItems";
import { ticketItemTransitions } from "../../db/schemas/ticketItemTransitions";
import { orderLineItems } from "../../db/schemas/orderLineItems";
import { domainEvents } from "../../db/schemas/domainEvents";
import { KitchenStationsService } from "../kitchenStationsService";
import { MenuItemsService } from "../menuItemsService";
import { OrdersService } from "../ordersService";
import {
  ConflictError,
} from "../../utils/ConflictError";
import { NotFoundError } from "../../utils/NotFoundError";
import {
  KitchenTicketsService,
  RECALL_WINDOW_MINUTES,
} from "../kitchenTicketsService";

/**
 * KitchenTicketsService state machines (docs/plan/05-kitchen.md): the
 * ticket flow (start -> bump -> served -> recall), the item flow
 * (start -> bump, ticket follows to ready), reroute, void-state guards,
 * and the queue read's filtering and ordering. Ticket generation and its
 * event dedupe live in the subscriber tests; these tests seed rows
 * directly to focus on the transitions.
 */

const stationsService = new KitchenStationsService(testDb);
const menuItemsService = new MenuItemsService(testDb);
const ordersService = new OrdersService(testDb);
const ticketsService = new KitchenTicketsService(testDb);

let sourceEventCounter = 1000;

/** Seeds a fired order line to hang a ticket item on. */
async function seedFiredLine(workspaceId: string, userId: string) {
  const { item } = await menuItemsService.createMenuItem({
    workspaceId,
    userId,
    name: `KDS Item ${Math.random().toString(36).slice(2, 8)}`,
    basePrice: 500,
  });
  if (!item) throw new Error("menu item was not created");

  const { order } = await ordersService.createOrder({
    workspaceId,
    userId,
    type: "takeaway",
    tableId: null,
    customerName: null,
    customerPhone: null,
    notes: null,
  });
  if (!order) throw new Error("order was not created");

  const [line] = await testDb
    .insert(orderLineItems)
    .values({
      orderId: order.id,
      menuItemId: item.id,
      itemName: item.name,
      unitPrice: 500,
      taxRate: 0,
      quantity: 1,
      status: "fired",
    })
    .returning();
  if (!line) throw new Error("order line was not created");

  return { order, line };
}

type SeedTicketOptions = {
  itemCount?: number;
  stationId?: string | null;
  state?: (typeof kitchenTickets.$inferSelect)["state"];
};

/** Inserts a ticket with queued items directly, one item per line. */
async function seedTicket(
  workspaceId: string,
  userId: string,
  options: SeedTicketOptions = {},
) {
  const { order, line } = await seedFiredLine(workspaceId, userId);

  const [ticket] = await testDb
    .insert(kitchenTickets)
    .values({
      workspaceId,
      orderId: order.id,
      courseId: null,
      tableId: null,
      stationId: options.stationId ?? null,
      state: options.state ?? "queued",
      sourceEventId: (sourceEventCounter += 1),
    })
    .returning();
  if (!ticket) throw new Error("ticket was not created");

  const items: (typeof kitchenTicketItems.$inferSelect)[] = [];
  for (let i = 0; i < (options.itemCount ?? 1); i += 1) {
    const seededLine =
      i === 0 ? line : (await seedFiredLine(workspaceId, userId)).line;
    const [inserted] = await testDb
      .insert(kitchenTicketItems)
      .values({
        ticketId: ticket.id,
        lineItemId: seededLine.id,
        stationId: options.stationId ?? null,
        state: "queued",
      })
      .returning();
    if (!inserted) throw new Error("ticket item was not created");
    items.push(inserted);
  }

  return { ticket, items };
}

describe("KitchenTicketsService — ticket flow", () => {
  it("starts a queued ticket to preparing and stamps its queued items", async () => {
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;
    const { ticket, items } = await seedTicket(ws, user, { itemCount: 2 });

    const { ticket: started } = await ticketsService.startTicket({
      ticketId: ticket.id,
      workspaceId: ws,
      userId: user,
    });

    expect(started?.state).toBe("preparing");
    expect(started?.items.every((item) => item.state === "preparing")).toBe(true);
    expect(started?.items.every((item) => item.startedAt !== null)).toBe(true);

    const transitions = await testDb
      .select()
      .from(ticketItemTransitions)
      .where(eq(ticketItemTransitions.ticketItemId, items[0]!.id));
    expect(transitions.map((t) => `${t.fromState}->${t.toState}`)).toContain(
      "queued->preparing",
    );

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.type, "kitchen.ticket.updated"));
    expect(events.some((e) => e.workspaceId === ws)).toBe(true);
  });

  it("bumps a preparing ticket to ready (items jump from queued too), then to served", async () => {
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;
    const { ticket } = await seedTicket(ws, user, { itemCount: 2 });

    const { ticket: ready } = await ticketsService.bumpTicket({
      ticketId: ticket.id,
      workspaceId: ws,
      userId: user,
    });

    expect(ready?.state).toBe("ready");
    expect(ready?.items.every((item) => item.state === "ready")).toBe(true);
    expect(ready?.items.every((item) => item.bumpedAt !== null)).toBe(true);

    const readyEvents = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.type, "kitchen.ticket.ready"));
    expect(readyEvents.some((e) => e.workspaceId === ws)).toBe(true);

    // The expo's terminal bump.
    const { ticket: served } = await ticketsService.bumpTicket({
      ticketId: ticket.id,
      workspaceId: ws,
      userId: user,
    });

    expect(served?.state).toBe("served");

    const servedEvents = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.type, "kitchen.ticket.served"));
    expect(servedEvents.some((e) => e.workspaceId === ws)).toBe(true);
  });

  it("recalls a served ticket within the window, re-queueing its items", async () => {
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;
    const { ticket, items } = await seedTicket(ws, user, { itemCount: 1 });

    await ticketsService.bumpTicket({ ticketId: ticket.id, workspaceId: ws, userId: user });
    await ticketsService.bumpTicket({ ticketId: ticket.id, workspaceId: ws, userId: user });

    const { ticket: recalled } = await ticketsService.recallTicket({
      ticketId: ticket.id,
      workspaceId: ws,
      userId: user,
    });

    expect(recalled?.state).toBe("recalled");
    expect(recalled?.items[0]?.state).toBe("queued");
    expect(recalled?.items[0]?.startedAt).toBeNull();
    expect(recalled?.items[0]?.bumpedAt).toBeNull();

    const transitions = await testDb
      .select()
      .from(ticketItemTransitions)
      .where(eq(ticketItemTransitions.ticketItemId, items[0]!.id));
    expect(transitions.map((t) => `${t.fromState}->${t.toState}`)).toContain(
      "ready->queued",
    );

    // The flow restarts: start again works on a recalled ticket.
    const { ticket: restarted } = await ticketsService.startTicket({
      ticketId: ticket.id,
      workspaceId: ws,
      userId: user,
    });
    expect(restarted?.state).toBe("preparing");
  });

  it("refuses to recall a ticket served beyond the recall window", async () => {
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;
    const { ticket } = await seedTicket(ws, user, { itemCount: 1 });

    await ticketsService.bumpTicket({ ticketId: ticket.id, workspaceId: ws, userId: user });
    await ticketsService.bumpTicket({ ticketId: ticket.id, workspaceId: ws, userId: user });

    // Backdate the serve stamp beyond the window.
    await testDb
      .update(kitchenTickets)
      .set({
        updatedAt: new Date(Date.now() - (RECALL_WINDOW_MINUTES + 5) * 60 * 1000),
      })
      .where(eq(kitchenTickets.id, ticket.id));

    await expect(
      ticketsService.recallTicket({
        ticketId: ticket.id,
        workspaceId: ws,
        userId: user,
      }),
    ).rejects.toThrow(ConflictError);
  });

  it("rejects illegal ticket transitions", async () => {
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;

    // A queued ticket cannot be recalled...
    const { ticket: queued } = await seedTicket(ws, user, { itemCount: 1 });
    await expect(
      ticketsService.recallTicket({
        ticketId: queued.id,
        workspaceId: ws,
        userId: user,
      }),
    ).rejects.toThrow(ConflictError);

    // ...and an already-served ticket cannot be bumped again beyond served.
    const { ticket: servedTicket } = await seedTicket(ws, user, {
      itemCount: 1,
      state: "served",
    });
    await expect(
      ticketsService.bumpTicket({
        ticketId: servedTicket.id,
        workspaceId: ws,
        userId: user,
      }),
    ).rejects.toThrow(ConflictError);
  });

  it("returns null for a ticket of another workspace", async () => {
    const tenant = await createTenant(testDb);
    const other = await createTenant(testDb);
    const { ticket } = await seedTicket(tenant.workspace.id, tenant.user.id);

    const { ticket: foreign } = await ticketsService.startTicket({
      ticketId: ticket.id,
      workspaceId: other.workspace.id,
      userId: other.user.id,
    });

    expect(foreign).toBeNull();
  });
});

describe("KitchenTicketsService — item flow", () => {
  it("starts and bumps an item, the ticket following to ready on the last bump", async () => {
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;
    const { ticket, items } = await seedTicket(ws, user, { itemCount: 2 });
    const first = items[0]!;
    const second = items[1]!;

    const { ticket: started } = await ticketsService.startTicketItem({
      ticketId: ticket.id,
      itemId: first.id,
      workspaceId: ws,
      userId: user,
    });
    expect(started?.state).toBe("preparing");
    expect(started?.items.find((item) => item.id === first.id)?.state).toBe(
      "preparing",
    );
    expect(started?.items.find((item) => item.id === second.id)?.state).toBe(
      "queued",
    );

    await ticketsService.bumpTicketItem({
      ticketId: ticket.id,
      itemId: first.id,
      workspaceId: ws,
      userId: user,
    });

    // The second item starts, then the last live item bump takes the
    // ticket to ready.
    await ticketsService.startTicketItem({
      ticketId: ticket.id,
      itemId: second.id,
      workspaceId: ws,
      userId: user,
    });

    const { ticket: ready } = await ticketsService.bumpTicketItem({
      ticketId: ticket.id,
      itemId: second.id,
      workspaceId: ws,
      userId: user,
    });
    expect(ready?.state).toBe("ready");

    const transitions = await testDb
      .select()
      .from(ticketItemTransitions)
      .where(eq(ticketItemTransitions.ticketItemId, second.id));
    expect(transitions.map((t) => `${t.fromState}->${t.toState}`)).toEqual(
      expect.arrayContaining(["queued->preparing", "preparing->ready"]),
    );
  });

  it("rejects item bumps from the wrong state", async () => {
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;
    const { ticket, items } = await seedTicket(ws, user, { itemCount: 1 });

    // Bumping a queued item without starting it is not a legal edge.
    await expect(
      ticketsService.bumpTicketItem({
        ticketId: ticket.id,
        itemId: items[0]!.id,
        workspaceId: ws,
        userId: user,
      }),
    ).rejects.toThrow(ConflictError);
  });
});

describe("KitchenTicketsService — reroute", () => {
  it("reroutes an un-bumped item to another station with a transition row", async () => {
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;
    const { station: target } = await stationsService.createStation({
      workspaceId: ws,
      userId: user,
      name: "Saute",
    });
    if (!target) throw new Error("station was not created");

    const { ticket, items } = await seedTicket(ws, user, { itemCount: 1 });

    const { ticket: rerouted } = await ticketsService.rerouteTicketItem({
      ticketId: ticket.id,
      itemId: items[0]!.id,
      stationId: target.id,
      workspaceId: ws,
      userId: user,
    });

    expect(rerouted?.items[0]?.stationId).toBe(target.id);

    const transitions = await testDb
      .select()
      .from(ticketItemTransitions)
      .where(eq(ticketItemTransitions.ticketItemId, items[0]!.id));
    expect(
      transitions.some((t) => t.reason?.startsWith("rerouted to")),
    ).toBe(true);
  });

  it("rejects rerouting a ready item and an unknown station", async () => {
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;
    const { station: target } = await stationsService.createStation({
      workspaceId: ws,
      userId: user,
      name: "Fryer",
    });
    if (!target) throw new Error("station was not created");

    const { ticket, items } = await seedTicket(ws, user, { itemCount: 1 });
    await ticketsService.startTicket({
      ticketId: ticket.id,
      workspaceId: ws,
      userId: user,
    });
    await ticketsService.bumpTicket({
      ticketId: ticket.id,
      workspaceId: ws,
      userId: user,
    });

    await expect(
      ticketsService.rerouteTicketItem({
        ticketId: ticket.id,
        itemId: items[0]!.id,
        stationId: target.id,
        workspaceId: ws,
        userId: user,
      }),
    ).rejects.toThrow(ConflictError);

    await expect(
      ticketsService.rerouteTicketItem({
        ticketId: ticket.id,
        itemId: items[0]!.id,
        stationId: "00000000-0000-0000-0000-000000000000",
        workspaceId: ws,
        userId: user,
      }),
    ).rejects.toThrow(NotFoundError);
  });
});

describe("KitchenTicketsService — queue read", () => {
  it("returns the active queue oldest first and filters by station and state", async () => {
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;

    const { station: grill } = await stationsService.createStation({
      workspaceId: ws,
      userId: user,
      name: "Queue Grill",
    });
    if (!grill) throw new Error("station was not created");

    const first = await seedTicket(ws, user, { stationId: grill.id });
    const second = await seedTicket(ws, user, { stationId: grill.id });
    const served = await seedTicket(ws, user, {
      stationId: grill.id,
      state: "served",
    });
    const unstationed = await seedTicket(ws, user); // no station

    const active = await ticketsService.getTickets({
      filters: { workspaceId: ws },
    });
    const activeIds = active.tickets.map((t) => t.id);
    expect(activeIds).toEqual([
      first.ticket.id,
      second.ticket.id,
      unstationed.ticket.id,
    ]);

    // The terminal `served` row is excluded from the active queue.
    expect(active.tickets.every((t) => t.state !== "served")).toBe(true);

    const grillOnly = await ticketsService.getTickets({
      filters: { workspaceId: ws, stationId: grill.id },
    });
    expect(grillOnly.tickets.every((t) => t.stationId === grill.id)).toBe(true);

    const servedOnly = await ticketsService.getTickets({
      filters: { workspaceId: ws, state: "served" },
    });
    expect(servedOnly.tickets.map((t) => t.id)).toEqual([served.ticket.id]);

    // The queue read carries expediting data.
    const withAge = active.tickets[0]!;
    expect(withAge.ageSeconds).toBeGreaterThanOrEqual(0);
    expect(withAge.items[0]?.elapsedSeconds).toBeGreaterThanOrEqual(0);
    expect(withAge.items[0]?.itemName).toBeTruthy();
  });

  it("returns null for a single read of another workspace's ticket", async () => {
    const tenant = await createTenant(testDb);
    const other = await createTenant(testDb);
    const { ticket } = await seedTicket(tenant.workspace.id, tenant.user.id);

    const { ticket: foreign } = await ticketsService.getTicketById({
      ticketId: ticket.id,
      workspaceId: other.workspace.id,
    });

    expect(foreign).toBeNull();
  });
});
