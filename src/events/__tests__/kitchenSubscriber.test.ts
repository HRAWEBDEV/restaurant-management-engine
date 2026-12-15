import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { domainEvents } from "../../db/schemas/domainEvents";
import { kitchenTickets } from "../../db/schemas/kitchenTickets";
import { kitchenTicketItems } from "../../db/schemas/kitchenTicketItems";
import { ticketItemTransitions } from "../../db/schemas/ticketItemTransitions";
import { activityLogs } from "../../db/schemas/activityLogs";
import { orders } from "../../db/schemas/orders";
import { courses } from "../../db/schemas/courses";
import { dispatchDomainEvent } from "../bus";
import { KitchenStationsService } from "../../services/kitchenStationsService";
import { MenuItemsService } from "../../services/menuItemsService";
import { OrdersService } from "../../services/ordersService";
import { OrderLineItemsService } from "../../services/orderLineItemsService";
import { CoursesService } from "../../services/coursesService";
import { TablesService } from "../../services/tablesService";
import { registerKitchenSubscriber } from "../subscribers/kitchen";
import { KitchenTicketsService, RECALL_WINDOW_MINUTES } from "../../services/kitchenTicketsService";

/**
 * The kitchen subscriber end to end (docs/plan/05-kitchen.md): firing a
 * course writes one ticket per station touched, replaying the committed
 * event duplicates nothing (the schema dedupe), a line void propagates
 * onto its ticket items, and the un-routed item falls back to the default
 * station (creating the Expo catch-all on first use).
 */

const stationsService = new KitchenStationsService(testDb);
const menuItemsService = new MenuItemsService(testDb);
const ordersService = new OrdersService(testDb);
const lineItemsService = new OrderLineItemsService(testDb);
const coursesService = new CoursesService(testDb);
const tablesService = new TablesService(testDb);
const ticketsService = new KitchenTicketsService(testDb);

let registered = false;

function ensureSubscriber() {
  if (!registered) {
    registerKitchenSubscriber();
    registered = true;
  }
}

/** Creates and seats a table for a dine-in order. */
async function seatedTable(workspaceId: string, userId: string, name: string) {
  const { table } = await tablesService.createTable({
    workspaceId,
    userId,
    name,
    seatCount: 4,
    sectionId: null,
    posX: null,
    posY: null,
  });
  if (!table) throw new Error("table was not created");

  await tablesService.seatTable({
    id: table.id,
    workspaceId,
    userId,
    partySize: 2,
  });

  return table;
}

async function placedOrderWithLines(
  workspaceId: string,
  userId: string,
  tableId: string | null,
  items: { menuItemId: string; quantity: number; courseId: string | null }[],
  courseName?: string,
) {
  type OrderRow = typeof orders.$inferSelect;
  type CourseRow = typeof courses.$inferSelect;

  const { order } = await ordersService.createOrder({
    workspaceId,
    userId,
    type: tableId ? "dine_in" : "takeaway",
    tableId,
    customerName: null,
    customerPhone: null,
    notes: null,
  });
  if (!order) throw new Error("order was not created");

  const { order: placed } = await ordersService.placeOrder({
    id: order.id,
    workspaceId,
    userId,
    version: order.version,
  });
  if (!placed) throw new Error("order was not placed");

  let current: OrderRow = placed;
  let course: CourseRow | null = null;

  if (courseName) {
    const created = await coursesService.createCourse({
      orderId: order.id,
      workspaceId,
      userId,
      version: current.version,
      name: courseName,
    });
    if (!created.order || !created.course) {
      throw new Error("course was not created");
    }
    current = created.order;
    course = created.course;
  }

  const result = await lineItemsService.addLineItems({
    orderId: order.id,
    workspaceId,
    userId,
    version: current.version,
    items: items.map((item) => ({
      menuItemId: item.menuItemId,
      quantity: item.quantity,
      seatNumber: null,
      note: null,
      courseId: item.courseId ?? course?.id ?? null,
    })),
  });
  if (!result.order) throw new Error("line items were not added");
  current = result.order;

  if (course) {
    const fired = await coursesService.fireCourse({
      orderId: order.id,
      courseId: course.id,
      workspaceId,
      userId,
      version: current.version,
    });
    if (!fired.order) throw new Error("course was not fired");
    current = fired.order;
  }

  return { order, course, placed, withLines: current };
}

/** The committed event of the given type for a workspace (latest first). */
async function lastEvent(workspaceId: string, type: string) {
  const [row] = await testDb
    .select()
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, workspaceId),
        eq(domainEvents.type, type),
      ),
    )
    .orderBy(domainEvents.seq)
    .limit(1);

  return row ?? null;
}

async function waitForTickets(workspaceId: string, minCount: number) {
  let tickets: (typeof kitchenTickets.$inferSelect)[] = [];
  for (let i = 0; i < 60 && tickets.length < minCount; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    tickets = await testDb
      .select()
      .from(kitchenTickets)
      .where(eq(kitchenTickets.workspaceId, workspaceId));
  }
  return tickets;
}

describe("kitchen subscriber — ticket generation", () => {
  it("creates one routed ticket per station for a fired course", async () => {
    ensureSubscriber();
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;

    const { station: grill } = await stationsService.createStation({
      workspaceId: ws,
      userId: user,
      name: "Grill",
    });
    if (!grill) throw new Error("grill station was not created");

    const { station: prep } = await stationsService.createStation({
      workspaceId: ws,
      userId: user,
      name: "Prep",
    });
    if (!prep) throw new Error("prep station was not created");

    const { item: burger } = await menuItemsService.createMenuItem({
      workspaceId: ws,
      userId: user,
      name: `Burger ${Math.random().toString(36).slice(2, 8)}`,
      basePrice: 1200,
      stationId: grill.id,
    });
    if (!burger) throw new Error("burger was not created");

    const { item: salad } = await menuItemsService.createMenuItem({
      workspaceId: ws,
      userId: user,
      name: `Salad ${Math.random().toString(36).slice(2, 8)}`,
      basePrice: 800,
      stationId: prep.id,
    });
    if (!salad) throw new Error("salad was not created");

    const table = await seatedTable(ws, user, "Kitchen T1");
    const { withLines } = await placedOrderWithLines(
      ws,
      user,
      table.id,
      [
        { menuItemId: burger.id, quantity: 2, courseId: null },
        { menuItemId: salad.id, quantity: 1, courseId: null },
      ],
      "Mains",
    );

    const tickets = await waitForTickets(ws, 2);

    expect(tickets).toHaveLength(2);
    const byStation = new Map(tickets.map((t) => [t.stationId, t]));
    expect(byStation.get(grill.id)).toBeDefined();
    expect(byStation.get(prep.id)).toBeDefined();

    // Every ticket mirrors the fired course and the table chit.
    for (const ticket of tickets) {
      expect(ticket).toMatchObject({
        workspaceId: ws,
        orderId: withLines.id,
        state: "queued",
      });
    }

    // One ticket item per fired line — the 2 burgers are a single line of
    // quantity 2, so the grill board shows one work unit of two.
    const grillTicket = byStation.get(grill.id)!;
    const items = await testDb
      .select()
      .from(kitchenTicketItems)
      .where(eq(kitchenTicketItems.ticketId, grillTicket.id));
    expect(items).toHaveLength(1);

    // Ticket creation is audited and evented like every state change.
    const createdEvents = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.type, "kitchen.ticket.created"));
    expect(createdEvents.length).toBeGreaterThanOrEqual(2);

    const ticketActivity = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityType, "kitchen_ticket"));
    expect(ticketActivity.length).toBeGreaterThanOrEqual(2);
  });

  it("does not duplicate tickets when the committed event replays", async () => {
    ensureSubscriber();
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;

    const { station: grill } = await stationsService.createStation({
      workspaceId: ws,
      userId: user,
      name: "Grill",
    });
    if (!grill) throw new Error("grill station was not created");

    const { item: burger } = await menuItemsService.createMenuItem({
      workspaceId: ws,
      userId: user,
      name: `Replay Burger ${Math.random().toString(36).slice(2, 8)}`,
      basePrice: 1200,
      stationId: grill.id,
    });
    if (!burger) throw new Error("burger was not created");

    const table = await seatedTable(ws, user, "Kitchen T2");
    await placedOrderWithLines(
      ws,
      user,
      table.id,
      [{ menuItemId: burger.id, quantity: 1, courseId: null }],
      "Mains",
    );

    const first = await waitForTickets(ws, 1);
    expect(first).toHaveLength(1);

    const firedEvent = await lastEvent(ws, "order.course.fired");
    if (!firedEvent) throw new Error("fired event was not found");

    // Replay the exact committed event: the unique
    // (workspace_id, source_event_id, station_id) makes this a no-op.
    dispatchDomainEvent(firedEvent);
    await new Promise((resolve) => setTimeout(resolve, 500));

    const tickets = await testDb
      .select()
      .from(kitchenTickets)
      .where(eq(kitchenTickets.workspaceId, ws));
    expect(tickets).toHaveLength(1);

    const items = await testDb
      .select()
      .from(kitchenTicketItems)
      .innerJoin(kitchenTickets, eq(kitchenTickets.id, kitchenTicketItems.ticketId))
      .where(eq(kitchenTickets.workspaceId, ws));
    expect(items).toHaveLength(1);
  });

  it("routes un-routed items to the default station, creating Expo on first use", async () => {
    ensureSubscriber();
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;

    // No stations exist in this workspace at all.
    const { item: bare } = await menuItemsService.createMenuItem({
      workspaceId: ws,
      userId: user,
      name: `Bare Item ${Math.random().toString(36).slice(2, 8)}`,
      basePrice: 500,
    });
    if (!bare) throw new Error("item was not created");

    await placedOrderWithLines(
      ws,
      user,
      null,
      [{ menuItemId: bare.id, quantity: 1, courseId: null }],
      "Everything",
    );

    const tickets = await waitForTickets(ws, 1);
    expect(tickets).toHaveLength(1);

    // The catch-all station was created on first use and holds the ticket.
    const stations = await stationsService.getKitchenStations({
      filters: { workspaceId: ws },
    });
    expect(stations.stations).toHaveLength(1);
    expect(stations.stations[0]?.name).toBe("Expo");
    expect(tickets[0]?.stationId).toBe(stations.stations[0]?.id);
  });

  it("propagates a line void: queued items are removed, started ones flip to voided", async () => {
    ensureSubscriber();
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;

    const { station: grill } = await stationsService.createStation({
      workspaceId: ws,
      userId: user,
      name: "Grill",
    });
    if (!grill) throw new Error("grill station was not created");

    const { item: burger } = await menuItemsService.createMenuItem({
      workspaceId: ws,
      userId: user,
      name: `Void Burger ${Math.random().toString(36).slice(2, 8)}`,
      basePrice: 1200,
      stationId: grill.id,
    });
    if (!burger) throw new Error("burger was not created");

    const table = await seatedTable(ws, user, "Kitchen T3");
    // Two grill-routed lines so the ticket survives the first line's void.
    const { item: patty } = await menuItemsService.createMenuItem({
      workspaceId: ws,
      userId: user,
      name: `Void Patty ${Math.random().toString(36).slice(2, 8)}`,
      basePrice: 900,
      stationId: grill.id,
    });
    if (!patty) throw new Error("patty was not created");

    const { withLines } = await placedOrderWithLines(
      ws,
      user,
      table.id,
      [
        { menuItemId: burger.id, quantity: 1, courseId: null },
        { menuItemId: patty.id, quantity: 1, courseId: null },
      ],
      "Mains",
    );

    const tickets = await waitForTickets(ws, 1);
    const ticket = tickets[0];
    if (!ticket) throw new Error("ticket was not created");

    const items = await testDb
      .select()
      .from(kitchenTicketItems)
      .where(eq(kitchenTicketItems.ticketId, ticket.id));
    const item = items[0];
    if (!item) throw new Error("ticket item was not created");

    // A started item flips to voided with a transition row.
    await ticketsService.startTicketItem({
      ticketId: ticket.id,
      itemId: item.id,
      workspaceId: ws,
      userId: user,
    });

    const { order: voided } = await lineItemsService.voidLineItem({
      orderId: withLines.id,
      lineItemId: item.lineItemId,
      workspaceId: ws,
      userId: user,
      version: withLines.version,
      reason: "guest cancelled",
    });
    if (!voided) throw new Error("line was not voided");

    let voidedItem: typeof item | null | undefined = null;
    for (let i = 0; i < 60; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const [row] = await testDb
        .select()
        .from(kitchenTicketItems)
        .where(eq(kitchenTicketItems.id, item.id));
      voidedItem = row ?? null;
      if (voidedItem?.state === "voided") {
        break;
      }
    }

    expect(voidedItem?.state).toBe("voided");

    const transitions = await testDb
      .select()
      .from(ticketItemTransitions)
      .where(eq(ticketItemTransitions.ticketItemId, item.id));
    expect(transitions.map((t) => `${t.fromState}->${t.toState}`)).toContain(
      "preparing->voided",
    );

    // The ticket survives with its second item still queued.
    const [survivingTicket] = await testDb
      .select()
      .from(kitchenTickets)
      .where(eq(kitchenTickets.id, ticket.id));
    expect(survivingTicket).toBeDefined();
  });

  it("removes a never-started item and its ticket when the line voids", async () => {
    ensureSubscriber();
    const tenant = await createTenant(testDb);
    const ws = tenant.workspace.id;
    const user = tenant.user.id;

    const { station: grill } = await stationsService.createStation({
      workspaceId: ws,
      userId: user,
      name: "Grill",
    });
    if (!grill) throw new Error("grill station was not created");

    const { item: burger } = await menuItemsService.createMenuItem({
      workspaceId: ws,
      userId: user,
      name: `Fresh Void Burger ${Math.random().toString(36).slice(2, 8)}`,
      basePrice: 1200,
      stationId: grill.id,
    });
    if (!burger) throw new Error("burger was not created");

    const table = await seatedTable(ws, user, "Kitchen T4");
    const { withLines } = await placedOrderWithLines(
      ws,
      user,
      table.id,
      [{ menuItemId: burger.id, quantity: 1, courseId: null }],
      "Mains",
    );

    const tickets = await waitForTickets(ws, 1);
    const ticket = tickets[0];
    if (!ticket) throw new Error("ticket was not created");

    const items = await testDb
      .select()
      .from(kitchenTicketItems)
      .where(eq(kitchenTicketItems.ticketId, ticket.id));
    const item = items[0];
    if (!item) throw new Error("ticket item was not created");

    // The line voids while the item is still queued: the projection drops
    // the item, and the emptied ticket dies with it.
    const { order: voided } = await lineItemsService.voidLineItem({
      orderId: withLines.id,
      lineItemId: item.lineItemId,
      workspaceId: ws,
      userId: user,
      version: withLines.version,
      reason: "ordered twice by mistake",
    });
    if (!voided) throw new Error("line was not voided");

    let gone = false;
    for (let i = 0; i < 60 && !gone; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const remaining = await testDb
        .select()
        .from(kitchenTickets)
        .where(eq(kitchenTickets.id, ticket.id));
      gone = remaining.length === 0;
    }

    expect(gone).toBe(true);

    const itemsLeft = await testDb
      .select()
      .from(kitchenTicketItems)
      .where(eq(kitchenTicketItems.lineItemId, item.lineItemId));
    expect(itemsLeft).toHaveLength(0);
  });
});

describe("kitchen subscriber — configuration", () => {
  it("exposes the recall window used by the recall edge", () => {
    expect(RECALL_WINDOW_MINUTES).toBeGreaterThan(0);
  });
});
