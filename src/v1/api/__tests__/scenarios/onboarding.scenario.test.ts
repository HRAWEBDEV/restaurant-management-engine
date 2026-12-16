import { afterEach, describe, expect, it } from "bun:test";
import {
  app,
  assetTracker,
  createAccountOwner,
  createOrganizationAccount,
  createWorkspace,
  jsonBody,
  jsonHeaders,
  pngFile,
  tenantHeaders,
} from "./helpers";

/**
 * Journey 1 — a restaurant signs up on the website and sets the scene up.
 * The owner lands on the api (health, docs), signs up through the public
 * one-call account route, reviews the permission catalog, brands the
 * organization (logo), opens a branch workspace with money-time settings,
 * and reads back the user info and the workspace's audit feed.
 */

const savedAssets = assetTracker();

afterEach(async () => {
  await savedAssets.flush();
});

describe("scenario: onboarding a restaurant", () => {
  it("walks from a cold visit to a configured organization and workspace", async () => {
    // The site is up and documents itself.
    const health = await app.request("/api/v1/health");
    expect(health.status).toBe(200);
    expect(await jsonBody<{ message: string }>(health)).toMatchObject({
      message: "version one is running",
    });

    const doc = await app.request("/api/v1/doc");
    expect(doc.status).toBe(200);
    const docBody = await jsonBody<{
      paths: Record<string, unknown>;
      components: {
        securitySchemes: Record<
          string,
          { type: string; in: string; name: string }
        >;
      };
      security: Array<Record<string, unknown>>;
    }>(doc);
    expect(Object.keys(docBody.paths)).toContain("/api/v1/permissions");
    // The tenant headers are collectible in the Swagger UI Authorize dialog
    // (apiKey-in-header schemes) and offered globally on every route.
    expect(docBody.components.securitySchemes).toMatchObject({
      organizationHeader: { type: "apiKey", in: "header", name: "x-organization-id" },
      workspaceHeader: { type: "apiKey", in: "header", name: "x-workspace-id" },
    });
    expect(docBody.security).toContainEqual({ organizationHeader: [] });
    expect(docBody.security).toContainEqual({ workspaceHeader: [] });

    // Sign up on the website: one call creates user + organization + default
    // workspace (with the group's money-time settings) and sets the cookies.
    const owner = await createAccountOwner({
      organizationName: "Nonna Verde",
      workspaceName: "Downtown",
      workspaceSettings: {
        currency: "EUR",
        timezone: "Europe/Berlin",
        businessDayBoundary: "05:00",
      },
    });
    expect(owner.workspace.organizationId).toBe(owner.organization.id);
    expect(owner.organization.slug).toBeTruthy();
    expect(owner.workspace.currency).toBe("EUR");
    expect(owner.workspace.timezone).toBe("Europe/Berlin");
    expect(owner.workspace.businessDayBoundary).toBe("05:00");

    // The signed-in owner reviews what each role can do before inviting.
    const permissions = await app.request("/api/v1/permissions", {
      headers: { cookie: owner.cookie },
    });
    expect(permissions.status).toBe(200);
    const permissionLevels = await jsonBody<{
      levels: {
        organization: { roles: Record<string, readonly string[]> };
        workspace: { roles: Record<string, readonly string[]> };
      };
    }>(permissions);
    expect(Object.keys(permissionLevels.levels.organization.roles)).toContain(
      "owner",
    );
    expect(Object.keys(permissionLevels.levels.workspace.roles)).toContain(
      "admin",
    );

    // They see the new organization in their list and open it.
    const list = await app.request("/api/v1/organizations", {
      headers: { cookie: owner.cookie },
    });
    expect(list.status).toBe(200);
    const organizations = await jsonBody<{
      organizations: Array<{ id: string }>;
    }>(list);
    expect(
      organizations.organizations.some(
        (organization) => organization.id === owner.organization.id,
      ),
    ).toBe(true);

    const organizationRead = await app.request(
      `/api/v1/organizations/${owner.organization.id}`,
      { headers: { cookie: owner.cookie } },
    );
    expect(organizationRead.status).toBe(200);
    const organizationBody = await jsonBody<{
      organization: { id: string };
      membership: { role: string };
    }>(organizationRead);
    expect(organizationBody.membership.role).toBe("owner");

    // They brand the organization with a logo.
    const form = new FormData();
    form.append("logo", pngFile("logo.png"), "logo.png");
    const logo = await app.request(
      `/api/v1/organizations/${owner.organization.id}/logo`,
      { method: "PUT", headers: { cookie: owner.cookie }, body: form },
    );
    expect(logo.status).toBe(200);
    const logoBody = await jsonBody<{ organization: { logo: string } }>(logo);
    savedAssets.track(logoBody.organization.logo);
    expect(logoBody.organization.logo).toMatch(/^organizations\/logos\/.+\.png$/);
    expect(await Bun.file(`static/${logoBody.organization.logo}`).exists()).toBe(
      true,
    );

    // They rename the restaurant group and the slug follows.
    const renamed = await app.request(
      `/api/v1/organizations/${owner.organization.id}`,
      {
        method: "PATCH",
        headers: { ...jsonHeaders(), cookie: owner.cookie },
        body: JSON.stringify({ name: "Nonna Verde Trattoria" }),
      },
    );
    expect(renamed.status).toBe(200);
    const renamedBody = await jsonBody<{ organization: { name: string; slug: string } }>(
      renamed,
    );
    expect(renamedBody.organization.name).toBe("Nonna Verde Trattoria");
    expect(renamedBody.organization.slug).not.toBe(owner.organization.slug);

    // Later, signed in, they open a second restaurant group...
    const second = await createOrganizationAccount(owner.cookie);
    expect(second.workspace.organizationId).toBe(second.organization.id);

    // ...and a branch workspace in the original one, created with the same
    // money-time settings so it serves the local menu from day one.
    const branch = await createWorkspace(
      owner.cookie,
      owner.organization.id,
      "Harbor Side",
      {
        currency: "EUR",
        timezone: "Europe/Berlin",
        businessDayBoundary: "05:00",
      },
    );
    expect(branch.workspace).toMatchObject({
      currency: "EUR",
      timezone: "Europe/Berlin",
      businessDayBoundary: "05:00",
    });

    const workspaceList = await app.request("/api/v1/workspaces", {
      headers: { cookie: owner.cookie },
    });
    expect(workspaceList.status).toBe(200);
    const workspaces = await jsonBody<{
      workspaces: Array<{ workspace: { id: string }; member: { role: string } }>;
    }>(workspaceList);
    const branchEntry = workspaces.workspaces.find(
      (entry) => entry.workspace.id === branch.workspace.id,
    );
    expect(branchEntry).toBeTruthy();

    const workspaceRead = await app.request(`/api/v1/workspaces/${branch.workspace.id}`, {
      headers: { cookie: owner.cookie },
    });
    expect(workspaceRead.status).toBe(200);
    const workspaceBody = await jsonBody<{
      workspace: { id: string };
      membership: { role: string };
      workspaceMembership: { role: string } | null;
    }>(workspaceRead);
    expect(workspaceBody.workspaceMembership?.role).toBe("admin");

    // The branch's day starts an hour earlier, so the owner tweaks the
    // boundary after opening it.
    const configured = await app.request(`/api/v1/workspaces/${branch.workspace.id}`, {
      method: "PATCH",
      headers: { ...jsonHeaders(), cookie: owner.cookie },
      body: JSON.stringify({
        businessDayBoundary: "04:00",
      }),
    });
    expect(configured.status).toBe(200);
    const configuredBody = await jsonBody<{
      workspace: { currency: string; timezone: string; businessDayBoundary: string };
    }>(configured);
    expect(configuredBody.workspace).toMatchObject({
      currency: "EUR",
      timezone: "Europe/Berlin",
      businessDayBoundary: "04:00",
    });

    // The owner checks their profile...
    const profile = await app.request("/api/v1/users/info", {
      headers: { cookie: owner.cookie },
    });
    expect(profile.status).toBe(200);
    const profileBody = await jsonBody<{ user: { email: string } }>(profile);
    expect(profileBody.user.email).toBe(owner.credentials.email);

    // ...and reads the branch workspace's audit feed, which already shows
    // the workspace's creation.
    const activity = await app.request("/api/v1/workspace/activity", {
      headers: {
        cookie: owner.cookie,
        ...tenantHeaders(owner.organization.id, branch.workspace.id),
      },
    });
    expect(activity.status).toBe(200);
    const activityBody = await jsonBody<{
      activity: Array<{ entityType: string; action: string }>;
    }>(activity);
    expect(activityBody.activity.length).toBeGreaterThan(0);
    expect(
      activityBody.activity.some(
        (row) => row.entityType === "workspace" && row.action === "created",
      ),
    ).toBe(true);
  });
});
