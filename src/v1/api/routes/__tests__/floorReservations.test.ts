import { nanoid } from "nanoid";
import { describe, expect, it } from "bun:test";
import { apiV1Routes } from "../../index";
import { testDb } from "../../../../db/__tests__/helpers/db";
import {
  addOrganizationMember,
  addWorkspaceMember,
} from "../../../../db/__tests__/helpers/factories";

/**
 * Route tests for the floor reservation endpoints, driven through the full
 * apiV1 app so authMiddleware, both tenant middlewares, routing, validation,
 * and error handlers run exactly as production. The seat route is the
 * lifecycle's bridge into the table state machine.
 */

const app = apiV1Routes;

const BASE = "/api/v1/workspace/floor/reservations";
const TABLES = "/api/v1/workspace/floor/tables";
const SCHEDULED_FOR = "2026-12-24T19:00:00.000Z";

function jsonHeaders() {
  return { "content-type": "application/json" };
}

function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

async function jsonBody<T extends object = Record<string, unknown>>(
  response: Response,
): Promise<T> {
  return (await response.json()) as T;
}

function signUpBody() {
  const id = nanoid(12).replaceAll("-", "").toLowerCase();
  return {
    name: `Test User ${id}`,
    email: `${id}@example.com`,
    password: "supersecret",
    username: `user_${id}`,
    firstName: "Test",
    lastName: "User",
  };
}

async function signUp() {
  const credentials = signUpBody();
  const response = await app.request("/api/v1/auth/sign-up/email", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify(credentials),
  });
  if (response.status !== 200) {
    throw new Error(`sign up failed with status ${response.status}`);
  }
  const body = await jsonBody<{ user: { id: string } }>(response);
  return { userId: body.user.id, cookie: cookieFrom(response) };
}

async function createOrganization(cookie: string) {
  const response = await app.request("/api/v1/organizations/account", {
    method: "POST",
    headers: { ...jsonHeaders(), cookie },
    body: JSON.stringify({
      organization: { name: `Acme ${nanoid(8)}` },
    }),
  });
  if (response.status !== 201) {
    throw new Error(
      `organization creation failed with status ${response.status}`,
    );
  }
  return jsonBody<{
    organization: { id: string };
    workspace: { id: string };
  }>(response);
}

function tenantHeaders(organizationId: string, workspaceId: string) {
  return {
    "x-organization-id": organizationId,
    "x-workspace-id": workspaceId,
  };
}

type ReservationPayload = {
  reservation: {
    id: string;
    guestName: string;
    status: string;
    tableId: string | null;
  };
};

async function createReservation(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  body: Record<string, unknown> = {},
) {
  const response = await app.request(BASE, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({
      guestName: "Ada Lovelace",
      partySize: 2,
      scheduledFor: SCHEDULED_FOR,
      ...body,
    }),
  });
  if (response.status !== 201) {
    throw new Error(`reservation creation failed with status ${response.status}`);
  }
  return jsonBody<ReservationPayload>(response);
}

async function createTable(
  cookie: string,
  organizationId: string,
  workspaceId: string,
  name: string,
  seatCount = 4,
) {
  const response = await app.request(TABLES, {
    method: "POST",
    headers: {
      ...jsonHeaders(),
      cookie,
      ...tenantHeaders(organizationId, workspaceId),
    },
    body: JSON.stringify({ name, seatCount }),
  });
  if (response.status !== 201) {
    throw new Error(`table creation failed with status ${response.status}`);
  }
  return jsonBody<{ table: { id: string } }>(response);
}

async function addWorkspaceRoleUser(
  organizationId: string,
  workspaceId: string,
  role: "admin" | "member",
) {
  const user = await signUp();
  const membership = await addOrganizationMember(testDb, {
    organizationId,
    userId: user.userId,
  });
  await addWorkspaceMember(testDb, {
    workspaceId,
    organizationMemberId: membership.id,
    organizationId,
    role,
  });
  return user;
}

describe("floor reservations tenancy and permissions", () => {
  it("rejects requests without a session with 401", async () => {
    const response = await app.request(BASE);

    expect(response.status).toBe(401);
    const body = await jsonBody<{ code?: string }>(response);
    expect(body.code).toBe("NOT_SIGNED_IN");
  });

  it("rejects a workspace member without floor grants on every route", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const member = await addWorkspaceRoleUser(
      organization.id,
      workspace.id,
      "member",
    );
    const reservation = await createReservation(
      cookie,
      organization.id,
      workspace.id,
    );
    const memberHeaders = {
      ...jsonHeaders(),
      cookie: member.cookie,
      ...tenantHeaders(organization.id, workspace.id),
    };

    const list = await app.request(BASE, { headers: memberHeaders });
    const create = await app.request(BASE, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({
        guestName: "Grace Hopper",
        partySize: 2,
        scheduledFor: SCHEDULED_FOR,
      }),
    });
    const update = await app.request(`${BASE}/${reservation.reservation.id}`, {
      method: "PATCH",
      headers: memberHeaders,
      body: JSON.stringify({ status: "confirmed" }),
    });
    const seat = await app.request(
      `${BASE}/${reservation.reservation.id}/seat`,
      {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ tableId: reservation.reservation.id }),
      },
    );
    const remove = await app.request(`${BASE}/${reservation.reservation.id}`, {
      method: "DELETE",
      headers: memberHeaders,
    });

    expect(list.status).toBe(403);
    expect(create.status).toBe(403);
    expect(update.status).toBe(403);
    expect(seat.status).toBe(403);
    expect(remove.status).toBe(403);
  });
});

describe("POST /workspace/floor/reservations", () => {
  it("creates a pending reservation", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const created = await createReservation(
      cookie,
      organization.id,
      workspace.id,
      { partySize: 5 },
    );

    expect(created.reservation).toMatchObject({
      guestName: "Ada Lovelace",
      partySize: 5,
      status: "pending",
    });
  });

  it("rejects a party size of 0 with 400", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(BASE, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({
        guestName: "Ada Lovelace",
        partySize: 0,
        scheduledFor: SCHEDULED_FOR,
      }),
    });

    expect(response.status).toBe(400);
  });

  it("404s an unknown pre-assigned table", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);

    const response = await app.request(BASE, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({
        guestName: "Ada Lovelace",
        partySize: 2,
        scheduledFor: SCHEDULED_FOR,
        tableId: "22222222-2222-4222-8222-222222222222",
      }),
    });

    expect(response.status).toBe(404);
  });
});

describe("PATCH /workspace/floor/reservations/{reservationId}", () => {
  it("confirms the reservation", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const reservation = await createReservation(
      cookie,
      organization.id,
      workspace.id,
    );

    const response = await app.request(`${BASE}/${reservation.reservation.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ status: "confirmed" }),
    });

    expect(response.status).toBe(200);
    const body = await jsonBody<ReservationPayload>(response);
    expect(body.reservation.status).toBe("confirmed");
  });

  it("409s an illegal transition", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const reservation = await createReservation(
      cookie,
      organization.id,
      workspace.id,
    );

    await app.request(`${BASE}/${reservation.reservation.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ status: "cancelled" }),
    });

    const response = await app.request(`${BASE}/${reservation.reservation.id}`, {
      method: "PATCH",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ status: "confirmed" }),
    });

    expect(response.status).toBe(409);
  });
});

describe("POST /workspace/floor/reservations/{reservationId}/seat", () => {
  it("seats the reservation at a free table and moves the table to seated", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const table = await createTable(
      cookie,
      organization.id,
      workspace.id,
      "T1",
      6,
    );
    const reservation = await createReservation(
      cookie,
      organization.id,
      workspace.id,
      { partySize: 4 },
    );

    const response = await app.request(
      `${BASE}/${reservation.reservation.id}/seat`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders(),
          cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
        body: JSON.stringify({ tableId: table.table.id }),
      },
    );

    expect(response.status).toBe(200);
    const body = await jsonBody<ReservationPayload>(response);
    expect(body.reservation).toMatchObject({
      status: "seated",
      tableId: table.table.id,
    });

    const tableRead = await jsonBody<{ table: { state: string } }>(
      await app.request(`${TABLES}/${table.table.id}`, {
        headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
      }),
    );
    expect(tableRead.table.state).toBe("seated");
  });

  it("409s a table too small without an override, and allows one with a reason", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const table = await createTable(
      cookie,
      organization.id,
      workspace.id,
      "T1",
      2,
    );
    const first = await createReservation(cookie, organization.id, workspace.id, {
      partySize: 4,
    });

    const blocked = await app.request(`${BASE}/${first.reservation.id}/seat`, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({ tableId: table.table.id }),
    });
    expect(blocked.status).toBe(409);

    const overrideWithoutReason = await app.request(
      `${BASE}/${first.reservation.id}/seat`,
      {
        method: "POST",
        headers: {
          ...jsonHeaders(),
          cookie,
          ...tenantHeaders(organization.id, workspace.id),
        },
        body: JSON.stringify({ tableId: table.table.id, overrideCapacity: true }),
      },
    );
    expect(overrideWithoutReason.status).toBe(409);

    const override = await app.request(`${BASE}/${first.reservation.id}/seat`, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie,
        ...tenantHeaders(organization.id, workspace.id),
      },
      body: JSON.stringify({
        tableId: table.table.id,
        overrideCapacity: true,
        reason: "family with a high chair",
      }),
    });
    expect(override.status).toBe(200);
  });
});

describe("DELETE /workspace/floor/reservations/{reservationId}", () => {
  it("deletes the reservation", async () => {
    const { cookie } = await signUp();
    const { organization, workspace } = await createOrganization(cookie);
    const reservation = await createReservation(
      cookie,
      organization.id,
      workspace.id,
    );

    const response = await app.request(`${BASE}/${reservation.reservation.id}`, {
      method: "DELETE",
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });

    expect(response.status).toBe(200);

    const read = await app.request(`${BASE}/${reservation.reservation.id}`, {
      headers: { cookie, ...tenantHeaders(organization.id, workspace.id) },
    });
    expect(read.status).toBe(404);
  });
});
