import { nanoid } from "nanoid";
import { and, eq } from "drizzle-orm";
import { user } from "../../../../auth-schema";
import { organizationMembers } from "../../schemas/organizationMembers";
import { organizations } from "../../schemas/organizations";
import { workspaceMembers } from "../../schemas/workspaceMembers";
import { workspaces } from "../../schemas/workspaces";
import { OrganizationsService } from "../../../services/organizationsService";
import { WorkspacesService } from "../../../services/workspacesService";
import { apiV1Routes } from "../../../v1/api/index";
import type { TestDb } from "./db";

/**
 * Inserts a Better Auth user row directly, the way a signup would. Emails and
 * usernames are unique per call, so tests can run in parallel without colliding.
 */
async function createTestUser(
  db: TestDb,
  overrides: {
    name?: string;
    email?: string;
    username?: string;
    firstName?: string;
    lastName?: string;
  } = {},
) {
  const id = `user_${nanoid(10)}`;
  // Better Auth's username plugin stores usernames lowercase; match that so
  // fixtures reflect what production rows look like.
  const username = (overrides.username ?? id).toLowerCase();
  const [created] = await db
    .insert(user)
    .values({
      id,
      name: overrides.name ?? `Test User ${id}`,
      email: overrides.email ?? `${id}@example.com`,
      username,
      firstName: overrides.firstName ?? "Test",
      lastName: overrides.lastName ?? "User",
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .returning();

  if (!created) {
    throw new Error("user insert returned no row");
  }

  return created;
}

/**
 * Creates an organization through the service (generated slug, owner
 * membership included) and returns it with the owner membership row.
 */
async function createTestOrganization(
  db: TestDb,
  userId: string,
  props: { name?: string; description?: string | null } = {},
) {
  const { organization } = await new OrganizationsService(
    db,
  ).createOrganization({
    userId,
    name: props.name ?? `Acme ${nanoid(8)}`,
    description: props.description ?? null,
  });

  const [membership] = await db
    .select()
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, organization.id),
        eq(organizationMembers.userId, userId),
      ),
    );

  if (!membership) {
    throw new Error("organization membership was not created");
  }

  return { organization, membership };
}

/** Creates a workspace through the service (creator becomes workspace admin). */
async function createTestWorkspace(
  db: TestDb,
  organizationId: string,
  userId: string,
  props: { name?: string; description?: string | null } = {},
) {
  const { workspace } = await new WorkspacesService(db).createWorkspace({
    organizationId,
    userId,
    name: props.name ?? `Workspace ${nanoid(8)}`,
    description: props.description ?? null,
  });

  if (!workspace) {
    throw new Error("workspace was not created; caller is not an organization member");
  }

  return workspace;
}

/** Inserts an additional organization membership directly. */
async function addOrganizationMember(
  db: TestDb,
  props: {
    organizationId: string;
    userId: string;
    role?: "owner" | "admin" | "member";
    addedBy?: string | null;
  },
) {
  const [member] = await db
    .insert(organizationMembers)
    .values({
      organizationId: props.organizationId,
      userId: props.userId,
      role: props.role ?? "member",
      addedBy: props.addedBy ?? null,
    })
    .returning();

  if (!member) {
    throw new Error("organization member insert returned no row");
  }

  return member;
}

/**
 * Inserts a workspace membership directly, tied to an existing organization
 * membership row (the composite FK requires it).
 */
async function addWorkspaceMember(
  db: TestDb,
  props: {
    workspaceId: string;
    organizationMemberId: string;
    organizationId: string;
    role?: "admin" | "member";
    addedBy?: string | null;
  },
) {
  const [member] = await db
    .insert(workspaceMembers)
    .values({
      workspaceId: props.workspaceId,
      organizationMemberId: props.organizationMemberId,
      organizationId: props.organizationId,
      role: props.role ?? "member",
      addedBy: props.addedBy ?? null,
    })
    .returning();

  if (!member) {
    throw new Error("workspace member insert returned no row");
  }

  return member;
}

type TenantProps = {
  organizationName?: string;
  workspaceName?: string;
};

/** The user fields tests rely on; both bundles satisfy this shape. */
type TenantUser = {
  id: string;
  email: string;
  name: string;
};

type TenantBundle = {
  user: TenantUser;
  organization: typeof organizations.$inferSelect;
  organizationMember: typeof organizationMembers.$inferSelect;
  workspace: typeof workspaces.$inferSelect;
  workspaceMember: typeof workspaceMembers.$inferSelect;
};

/**
 * One-call tenancy bundle for service-level tests: a user who owns an
 * organization with one default workspace, plus every membership row in
 * between. Extra members are composed with addOrganizationMember /
 * addWorkspaceMember on top of the returned rows.
 */
async function createTenant(
  db: TestDb,
  props: TenantProps = {},
): Promise<TenantBundle> {
  const user = await createTestUser(db);
  const { organization, membership } = await createTestOrganization(
    db,
    user.id,
    { name: props.organizationName },
  );
  const workspace = await createTestWorkspace(
    db,
    organization.id,
    user.id,
    { name: props.workspaceName },
  );

  const [workspaceMember] = await db
    .select()
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, workspace.id));

  if (!workspaceMember) {
    throw new Error("workspace membership was not created");
  }

  return {
    user,
    organization,
    organizationMember: membership,
    workspace,
    workspaceMember,
  };
}

/** Collects Set-Cookie pairs into a Cookie header for the next request. */
function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

type TenantSessionBundle = TenantBundle & {
  /** Cookie header value of the owner's signed-in session. */
  cookie: string;
};

/**
 * One-call tenancy bundle with a live session, for route-level tests: signs
 * the owner up through the api (real Better Auth session cookies), creates
 * the organization + default workspace through
 * POST /organizations/account, then reads the persisted rows back.
 */
async function createTenantWithSession(
  db: TestDb,
  props: TenantProps = {},
): Promise<TenantSessionBundle> {
  const id = nanoid(12).replaceAll("-", "").toLowerCase();
  const signUpResponse = await apiV1Routes.request("/api/v1/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: `Test User ${id}`,
      email: `${id}@example.com`,
      password: "supersecret",
      username: `user_${id}`,
      firstName: "Test",
      lastName: "User",
    }),
  });
  if (signUpResponse.status !== 200) {
    throw new Error(`sign up failed with status ${signUpResponse.status}`);
  }
  const signUp = (await signUpResponse.json()) as {
    user: { id: string; email: string; name: string };
  };
  const cookie = cookieFrom(signUpResponse);

  const accountResponse = await apiV1Routes.request(
    "/api/v1/organizations/account",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
      },
      body: JSON.stringify({
        organization: {
          name: props.organizationName ?? `Acme ${nanoid(8)}`,
        },
      }),
    },
  );
  if (accountResponse.status !== 201) {
    throw new Error(
      `organization account creation failed with status ${accountResponse.status}`,
    );
  }
  const account = (await accountResponse.json()) as {
    organization: { id: string };
    workspace: { id: string };
  };

  const [organization] = await db
    .select()
    .from(organizations)
    .where(eq(organizations.id, account.organization.id));
  if (!organization) {
    throw new Error("organization row was not found after creation");
  }
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, account.workspace.id));
  if (!workspace) {
    throw new Error("workspace row was not found after creation");
  }
  const [organizationMember] = await db
    .select()
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, organization.id),
        eq(organizationMembers.userId, signUp.user.id),
      ),
    );
  if (!organizationMember) {
    throw new Error("organization membership was not created");
  }
  const [workspaceMember] = await db
    .select()
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, workspace.id));
  if (!workspaceMember) {
    throw new Error("workspace membership was not created");
  }

  return {
    user: signUp.user,
    organization,
    organizationMember,
    workspace,
    workspaceMember,
    cookie,
  };
}

export {
  addOrganizationMember,
  addWorkspaceMember,
  createTenant,
  createTenantWithSession,
  createTestOrganization,
  createTestUser,
  createTestWorkspace,
};
