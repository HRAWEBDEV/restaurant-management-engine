import { eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { domainEvents } from "../../db/schemas/domainEvents";
import { EventLogger } from "../eventLoggerService";
import { DomainEventsService } from "../domainEventsService";

describe("EventLogger.record", () => {
  it("writes the event row with the tenant scope and returns it", async () => {
    const tenant = await createTenant(testDb);

    const event = await new EventLogger(testDb).record({
      organizationId: tenant.organization.id,
      workspaceId: tenant.workspace.id,
      type: "catalog.category.created",
      payload: { categoryId: "00000000-0000-4000-8000-0000000000aa" },
      actorUserId: tenant.user.id,
    });

    expect(event).toMatchObject({
      organizationId: tenant.organization.id,
      workspaceId: tenant.workspace.id,
      type: "catalog.category.created",
      payload: { categoryId: "00000000-0000-4000-8000-0000000000aa" },
      actorUserId: tenant.user.id,
    });

    const { events } = await new DomainEventsService(
      testDb,
    ).getWorkspaceEventsSince({
      workspaceId: tenant.workspace.id,
      since: 0,
    });
    expect(events.some((row) => row.seq === event.seq)).toBe(true);
  });

  it("disappears when the transaction rolls back", async () => {
    const tenant = await createTenant(testDb);

    await expect(
      testDb.transaction(async (tx) => {
        await new EventLogger(tx).record({
          organizationId: tenant.organization.id,
          workspaceId: tenant.workspace.id,
          type: "catalog.category.created",
          payload: { categoryId: "rolled-back" },
          actorUserId: tenant.user.id,
        });

        throw new Error("rollback");
      }),
    ).rejects.toMatchObject({ message: "rollback" });

    const { events } = await new DomainEventsService(
      testDb,
    ).getWorkspaceEventsSince({
      workspaceId: tenant.workspace.id,
      since: 0,
    });
    expect(
      events.some(
        (event) =>
          (event.payload as { categoryId?: string }).categoryId ===
          "rolled-back",
      ),
    ).toBe(false);
  });
});

describe("DomainEventsService.getWorkspaceEventsSince", () => {
  it("returns only the workspace's events after the cursor, oldest first", async () => {
    const tenant = await createTenant(testDb);
    const other = await createTenant(testDb);
    const logger = new EventLogger(testDb);

    const first = await logger.record({
      organizationId: tenant.organization.id,
      workspaceId: tenant.workspace.id,
      type: "catalog.category.created",
      payload: { categoryId: "first" },
      actorUserId: null,
    });
    await logger.record({
      organizationId: other.organization.id,
      workspaceId: other.workspace.id,
      type: "catalog.category.created",
      payload: { categoryId: "foreign" },
      actorUserId: null,
    });
    const second = await logger.record({
      organizationId: tenant.organization.id,
      workspaceId: tenant.workspace.id,
      type: "catalog.category.updated",
      payload: { categoryId: "second" },
      actorUserId: null,
    });

    const { events } = await new DomainEventsService(
      testDb,
    ).getWorkspaceEventsSince({
      workspaceId: tenant.workspace.id,
      since: first.seq,
    });

    expect(events.map((event) => event.seq)).toEqual([second.seq]);
    expect(
      events.every((event) => event.workspaceId === tenant.workspace.id),
    ).toBe(true);
  });
});

describe("domain_events table", () => {
  it("orders seqs monotonically across workspaces", async () => {
    const first = await createTenant(testDb);
    const second = await createTenant(testDb);
    const logger = new EventLogger(testDb);

    const fromFirst = await logger.record({
      organizationId: first.organization.id,
      workspaceId: first.workspace.id,
      type: "catalog.category.created",
      payload: {},
      actorUserId: null,
    });
    const fromSecond = await logger.record({
      organizationId: second.organization.id,
      workspaceId: second.workspace.id,
      type: "catalog.category.created",
      payload: {},
      actorUserId: null,
    });

    expect(fromSecond.seq).toBeGreaterThan(fromFirst.seq);
    const [row] = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.seq, fromSecond.seq));
    expect(row?.workspaceId).toBe(second.workspace.id);
  });
});
