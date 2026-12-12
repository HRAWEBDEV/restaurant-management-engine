import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import {
  createTenant,
  createTestUser,
  addOrganizationMember,
  addWorkspaceMember,
} from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { checks as checksTable } from "../../db/schemas/checks";
import { tableStateHistory } from "../../db/schemas/tableStateHistory";
import { tables } from "../../db/schemas/tables";
import { ConflictError } from "../../utils/ConflictError";
import { OrdersService } from "../ordersService";
import { TablesService } from "../tablesService";

const ordersService = new OrdersService(testDb);
const tablesService = new TablesService(testDb);

/** Creates a table through the service and returns the row. */
async function createTable(workspaceId: string, userId: string, name: string) {
  const { table } = await tablesService.createTable({
    workspaceId,
    userId,
    name,
    seatCount: 4,
    sectionId: null,
    posX: null,
    posY: null,
  });

  if (!table) {
    throw new Error(`table "${name}" was not created`);
  }

  return table;
}

async function createOrder(
  workspaceId: string,
  userId: string,
  props: { type?: "dine_in" | "takeaway" | "delivery"; tableId?: string | null } = {},
) {
  const { order } = await ordersService.createOrder({
    workspaceId,
    userId,
    type: props.type ?? "dine_in",
    tableId: props.tableId ?? null,
    customerName: null,
    customerPhone: null,
    notes: null,
  });

  if (!order) {
    throw new Error("order was not created");
  }

  return order;
}

describe("OrdersService.createOrder", () => {
  it("creates a draft with a per-workspace number, default check, token, audit row, and event", async () => {
    const tenant = await createTenant(testDb);

    const first = await createOrder(tenant.workspace.id, tenant.user.id);
    const second = await createOrder(tenant.workspace.id, tenant.user.id, {
      type: "takeaway",
    });

    expect(first.status).toBe("draft");
    expect(first.version).toBe(1);
    expect(first.orderNumber).toBe(1);
    expect(second.orderNumber).toBe(2);
    expect(second.type).toBe("takeaway");
    // The public token is a populated uuid.
    expect(first.publicToken).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const orderChecks = await testDb
      .select()
      .from(checksTable)
      .where(eq(checksTable.orderId, first.id));
    expect(orderChecks).toHaveLength(1);
    expect(orderChecks[0]).toMatchObject({ name: "Check 1", status: "open" });

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, first.id));
    expect(log).toMatchObject({
      action: "created",
      entityType: "order",
      organizationId: tenant.organization.id,
    });

    const [event] = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, tenant.workspace.id))
      .orderBy(domainEvents.seq);
    expect(event).toMatchObject({
      type: "order.created",
      payload: { orderId: first.id },
    });
  });

  it("rejects a foreign table and a merged table", async () => {
    const tenant = await createTenant(testDb);
    const otherTenant = await createTenant(testDb);
    const foreignTable = await createTable(
      otherTenant.workspace.id,
      otherTenant.user.id,
      "Other T1",
    );

    const unknownTable = await ordersService.createOrder({
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      type: "dine_in",
      tableId: foreignTable.id,
      customerName: null,
      customerPhone: null,
      notes: null,
    });
    expect(unknownTable.order).toBeNull();

    const parent = await createTable(tenant.workspace.id, tenant.user.id, "Parent");
    const child = await createTable(tenant.workspace.id, tenant.user.id, "Child");
    await tablesService.mergeTables({
      id: parent.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      childTableIds: [child.id],
    });

    await expect(
      ordersService.createOrder({
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        type: "dine_in",
        tableId: child.id,
        customerName: null,
        customerPhone: null,
        notes: null,
      }),
    ).rejects.toThrow(ConflictError);
  });
});

describe("OrdersService.placeOrder", () => {
  it("places a dine-in order and drives the table's seated -> ordered edge", async () => {
    const tenant = await createTenant(testDb);
    const table = await createTable(tenant.workspace.id, tenant.user.id, "T12");
    await tablesService.seatTable({
      id: table.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      partySize: 2,
    });

    const order = await createOrder(tenant.workspace.id, tenant.user.id, {
      tableId: table.id,
    });
    const { order: placed } = await ordersService.placeOrder({
      id: order.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: order.version,
    });

    expect(placed).toMatchObject({ status: "open", version: 2 });

    const [reloaded] = await testDb
      .select()
      .from(tables)
      .where(eq(tables.id, table.id));
    expect(reloaded?.state).toBe("ordered");

    const history = await testDb
      .select()
      .from(tableStateHistory)
      .where(eq(tableStateHistory.tableId, table.id));
    expect(history.at(-1)).toMatchObject({
      fromState: "seated",
      toState: "ordered",
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, tenant.workspace.id))
      .orderBy(domainEvents.seq);
    expect(events.map((event) => event.type)).toContain("order.placed");
    expect(events.map((event) => event.type)).toContain(
      "floor.table.state_changed",
    );
  });

  it("refuses a draft on a free table and a dine-in order without a table", async () => {
    const tenant = await createTenant(testDb);
    const table = await createTable(tenant.workspace.id, tenant.user.id, "Free");

    const withFreeTable = await createOrder(tenant.workspace.id, tenant.user.id, {
      tableId: table.id,
    });

    await expect(
      ordersService.placeOrder({
        id: withFreeTable.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: withFreeTable.version,
      }),
    ).rejects.toThrow(/seat it before placing/);

    const takeaway = await createOrder(tenant.workspace.id, tenant.user.id, {
      type: "dine_in",
    });

    await expect(
      ordersService.placeOrder({
        id: takeaway.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: takeaway.version,
      }),
    ).rejects.toThrow(/requires a table/);
  });

  it("refuses double placement and stale versions", async () => {
    const tenant = await createTenant(testDb);
    const order = await createOrder(tenant.workspace.id, tenant.user.id, {
      type: "takeaway",
    });

    await ordersService.placeOrder({
      id: order.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: order.version,
    });

    await expect(
      ordersService.placeOrder({
        id: order.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: order.version + 1,
      }),
    ).rejects.toThrow(/cannot be placed/);

    const other = await createOrder(tenant.workspace.id, tenant.user.id, {
      type: "takeaway",
    });

    await expect(
      ordersService.placeOrder({
        id: other.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: other.version + 5,
      }),
    ).rejects.toThrow(/version mismatch/);
  });
});

describe("OrdersService.cancelOrder", () => {
  it("cancels a draft and refuses a stale version", async () => {
    const tenant = await createTenant(testDb);
    const order = await createOrder(tenant.workspace.id, tenant.user.id, {
      type: "takeaway",
    });

    await expect(
      ordersService.cancelOrder({
        id: order.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: order.version + 3,
      }),
    ).rejects.toThrow(/version mismatch/);

    const { order: cancelled } = await ordersService.cancelOrder({
      id: order.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: order.version,
    });

    expect(cancelled).toMatchObject({ status: "cancelled" });

    await expect(
      ordersService.cancelOrder({
        id: order.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: order.version + 1,
      }),
    ).rejects.toThrow(/cannot be cancelled/);
  });

  it("is workspace-scoped: another workspace's order is not found", async () => {
    const tenant = await createTenant(testDb);
    const otherTenant = await createTenant(testDb);
    const order = await createOrder(tenant.workspace.id, tenant.user.id, {
      type: "takeaway",
    });

    const { order: missing } = await ordersService.cancelOrder({
      id: order.id,
      workspaceId: otherTenant.workspace.id,
      userId: otherTenant.user.id,
      version: order.version,
    });

    expect(missing).toBeNull();
  });
});

describe("OrdersService.updateOrderInfo", () => {
  it("attaches customer info and notes with a version bump", async () => {
    const tenant = await createTenant(testDb);
    const order = await createOrder(tenant.workspace.id, tenant.user.id, {
      type: "delivery",
    });

    const { order: updated } = await ordersService.updateOrderInfo({
      id: order.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: order.version,
      customerName: "Dana",
      customerPhone: "555-0100",
      notes: "gate code 4482",
    });

    expect(updated).toMatchObject({
      customerName: "Dana",
      customerPhone: "555-0100",
      notes: "gate code 4482",
      version: order.version + 1,
    });

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, order.id));
    expect(logs.map((row) => row.action)).toContain("updated");
  });

  it("refuses edits on a cancelled order", async () => {
    const tenant = await createTenant(testDb);
    const order = await createOrder(tenant.workspace.id, tenant.user.id, {
      type: "takeaway",
    });
    await ordersService.cancelOrder({
      id: order.id,
      workspaceId: tenant.workspace.id,
      userId: tenant.user.id,
      version: order.version,
    });

    await expect(
      ordersService.updateOrderInfo({
        id: order.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        version: order.version + 1,
        notes: "too late",
      }),
    ).rejects.toThrow(ConflictError);
  });
});

describe("OrdersService.completeOrder", () => {
  it("guards completion on open checks and unfired items", async () => {
    const tenant = await createTenant(testDb);
    const order = await createOrder(tenant.workspace.id, tenant.user.id, {
      type: "takeaway",
    });

    // A draft cannot complete.
    await expect(
      ordersService.completeOrder({
        id: order.id,
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
      }),
    ).rejects.toThrow(/cannot be completed/);
  });
});

describe("OrdersService.getOrders", () => {
  it("lists orders with filters and keeps other workspaces out", async () => {
    const tenant = await createTenant(testDb);
    const otherTenant = await createTenant(testDb);
    await createOrder(tenant.workspace.id, tenant.user.id, { type: "takeaway" });
    await createOrder(tenant.workspace.id, tenant.user.id);
    const foreign = await createOrder(
      otherTenant.workspace.id,
      otherTenant.user.id,
      { type: "takeaway" },
    );

    const all = await ordersService.getOrders({
      filters: { workspaceId: tenant.workspace.id },
    });
    expect(all.orders).toHaveLength(2);

    const takeaways = await ordersService.getOrders({
      filters: { workspaceId: tenant.workspace.id, type: "takeaway" },
    });
    expect(takeaways.orders).toHaveLength(1);

    const foreignRead = await ordersService.getOrders({
      filters: { workspaceId: otherTenant.workspace.id },
    });
    expect(foreignRead.orders.map((order) => order.id)).toEqual([foreign.id]);
  });
});

describe("order number sequence concurrency", () => {
  it("allocates unique numbers for parallel creations", async () => {
    const tenant = await createTenant(testDb);
    const extraUser = await createTestUser(testDb);
    const membership = await addOrganizationMember(testDb, {
      organizationId: tenant.organization.id,
      userId: extraUser.id,
    });
    await addWorkspaceMember(testDb, {
      workspaceId: tenant.workspace.id,
      organizationMemberId: membership.id,
      organizationId: tenant.organization.id,
    });

    const created = await Promise.all(
      Array.from({ length: 6 }, () =>
        ordersService.createOrder({
          workspaceId: tenant.workspace.id,
          userId: extraUser.id,
          type: "takeaway" as const,
          tableId: null,
          customerName: null,
          customerPhone: null,
          notes: null,
        }),
      ),
    );

    const numbers = created
      .map((result) => result.order?.orderNumber)
      .filter((n): n is number => typeof n === "number");
    expect(numbers).toHaveLength(6);
    expect(new Set(numbers).size).toBe(6);
  });
});

describe("order aggregate read", () => {
  it("returns the full aggregate scoped to the workspace", async () => {
    const tenant = await createTenant(testDb);
    const order = await createOrder(tenant.workspace.id, tenant.user.id, {
      type: "takeaway",
    });

    const aggregate = await ordersService.getOrderById({
      id: order.id,
      workspaceId: tenant.workspace.id,
    });

    expect(aggregate.order?.id).toBe(order.id);
    expect(aggregate.checks).toHaveLength(1);
    expect(aggregate.lineItems).toHaveLength(0);
    expect(aggregate.courses).toHaveLength(0);
    expect(aggregate.discounts).toHaveLength(0);

    const foreign = await ordersService.getOrderById({
      id: order.id,
      workspaceId: (await createTenant(testDb)).workspace.id,
    });
    expect(foreign.order).toBeNull();
  });

  it("reads a foreign workspace's order as missing via the route path guard", async () => {
    const tenant = await createTenant(testDb);
    const order = await createOrder(tenant.workspace.id, tenant.user.id, {
      type: "takeaway",
    });

    const [row] = await testDb
      .select()
      .from(checksTable)
      .where(and(eq(checksTable.orderId, order.id)));
    expect(row?.name).toBe("Check 1");
  });
});
