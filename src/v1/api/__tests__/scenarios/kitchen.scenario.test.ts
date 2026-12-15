import { describe, expect, it } from "bun:test";
import {
  app,
  createOrganizationAccount,
  jsonBody,
  jsonHeaders,
  pollUntil,
  signUpPersona,
  tenantHeaders,
} from "./helpers";
import { registerChannelSubscribers } from "../../../../events/channels";

const KITCHEN = "/api/v1/workspace/kitchen";

/**
 * Journey 7 — the kitchen flow is live (Phase 5). The owner routes an item
 * to a station, fires the course, the subscriber projects routed tickets
 * onto the KDS queue, and the flow runs start -> item bump -> ticket bump
 * (served) -> recall -> restart — the first end-to-end service demo
 * (M6): seat -> order -> fire -> bump -> ready.
 */
describe("scenario: kitchen flow end to end", () => {
  it("fires a course and runs the KDS queue to served and back", async () => {
    // The ticket generation subscriber is a startup channel; tests opt in.
    registerChannelSubscribers();

    const owner = await signUpPersona();
    const account = await createOrganizationAccount(owner.cookie);
    const organizationId = account.organization.id;
    const workspaceId = account.workspace.id;
    const headers = {
      ...jsonHeaders(),
      cookie: owner.cookie,
      ...tenantHeaders(organizationId, workspaceId),
    };

    // One grill station and one item routed to it.
    const station = await jsonBody<{ station: { id: string } }>(
      await app.request("/api/v1/workspace/catalog/stations", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Scenario Grill" }),
      }),
    );
    const item = await jsonBody<{ item: { id: string } }>(
      await app.request("/api/v1/workspace/catalog/items", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "KDS Burger",
          basePrice: 1000,
          stationId: station.station.id,
        }),
      }),
    );
    expect(item.item.id).toBeTruthy();

    // Seat, order, place, add the item, fire the round.
    const table = await jsonBody<{ table: { id: string } }>(
      await app.request("/api/v1/workspace/floor/tables", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Kitchen T1", seatCount: 2 }),
      }),
    );
    await app.request(`/api/v1/workspace/floor/tables/${table.table.id}/seat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ partySize: 2 }),
    });

    const created = await jsonBody<{ order: { id: string; version: number } }>(
      await app.request("/api/v1/workspace/orders", {
        method: "POST",
        headers,
        body: JSON.stringify({ type: "dine_in", tableId: table.table.id }),
      }),
    );
    const orderId = created.order.id;
    const placed = await jsonBody<{ order: { version: number } }>(
      await app.request(`/api/v1/workspace/orders/${orderId}/place`, {
        method: "POST",
        headers,
        body: JSON.stringify({ version: created.order.version }),
      }),
    );
    const withItem = await jsonBody<{ order: { version: number } }>(
      await app.request(`/api/v1/workspace/orders/${orderId}/items`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          version: placed.order.version,
          items: [{ menuItemId: item.item.id, quantity: 2 }],
        }),
      }),
    );
    const course = await jsonBody<{ course: { id: string }; order: { version: number } }>(
      await app.request(`/api/v1/workspace/orders/${orderId}/courses`, {
        method: "POST",
        headers,
        body: JSON.stringify({ version: withItem.order.version, name: "Mains" }),
      }),
    );
    await app.request(
      `/api/v1/workspace/orders/${orderId}/courses/${course.course.id}/fire`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ version: course.order.version }),
      },
    );

    // The subscriber projects the fired course onto the KDS queue.
    const queue = await pollUntil(
      async () =>
        jsonBody<{ tickets: { id: string; state: string; items: { id: string; itemName: string; quantity: number }[] }[] }>(
          await app.request(`${KITCHEN}/tickets`, { headers }),
        ),
      (body) => body.tickets.length > 0,
    );
    const ticket = queue.tickets[0];
    if (!ticket) throw new Error("kitchen ticket never appeared");
    expect(ticket.state).toBe("queued");
    expect(ticket.items[0]?.quantity).toBe(2);
    expect(ticket.items[0]?.itemName).toBe("KDS Burger");

    // The grill cook starts the ticket, then works and bumps the item.
    const started = await jsonBody<{ ticket: { state: string } }>(
      await app.request(`${KITCHEN}/tickets/${ticket.id}/start`, {
        method: "POST",
        headers,
      }),
    );
    expect(started.ticket.state).toBe("preparing");

    const firstItem = ticket.items[0];
    if (!firstItem) throw new Error("ticket item missing");

    const bumpedItem = await jsonBody<{ ticket: { state: string } }>(
      await app.request(
        `${KITCHEN}/tickets/${ticket.id}/items/${firstItem.id}/bump`,
        { method: "POST", headers },
      ),
    );
    expect(bumpedItem.ticket.state).toBe("ready");

    // The expo's second bump serves the ticket.
    const served = await jsonBody<{ ticket: { state: string } }>(
      await app.request(`${KITCHEN}/tickets/${ticket.id}/bump`, {
        method: "POST",
        headers,
      }),
    );
    expect(served.ticket.state).toBe("served");

    // Wrong table — recall reopens it and the flow restarts.
    const recalled = await jsonBody<{
      ticket: { state: string; items: { state: string }[] };
    }>(
      await app.request(`${KITCHEN}/tickets/${ticket.id}/recall`, {
        method: "POST",
        headers,
      }),
    );
    expect(recalled.ticket.state).toBe("recalled");
    expect(recalled.ticket.items[0]?.state).toBe("queued");

    const restarted = await jsonBody<{ ticket: { state: string } }>(
      await app.request(`${KITCHEN}/tickets/${ticket.id}/start`, {
        method: "POST",
        headers,
      }),
    );
    expect(restarted.ticket.state).toBe("preparing");

    // The history read still finds the ticket by its exact state.
    const history = await jsonBody<{ tickets: number } | { tickets: unknown[] }>(
      await app.request(`${KITCHEN}/tickets?state=served`, { headers }),
    );
    expect(history.tickets).toHaveLength(0); // the serve was recalled away
  });

  it("rejects the kitchen surface for an unauthenticated client", async () => {
    const response = await app.request(`${KITCHEN}/tickets`);

    // The route sits behind the auth guard: no session, no kitchen.
    expect(response.status).toBe(401);
  });
});
