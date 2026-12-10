import { afterEach, describe, expect, it } from "bun:test";
import { testDb } from "../../../../db/__tests__/helpers/db";
import { createTenantWithSession } from "../../../../db/__tests__/helpers/factories";
import {
  app,
  assetTracker,
  jsonBody,
  jsonHeaders,
  pngFile,
  signInPersona,
  signUpPersona,
  tenantHeaders,
} from "./helpers";

/**
 * Journey 2 — staffing the restaurant. The owner invites staff by email,
 * an invitee accepts and joins the workspace, a persona declines, an
 * invitation gets revoked, roles are raised, a staff account is created
 * directly (with an initial password), that staff member signs in, manages
 * their own profile, image, sessions, and password, and finally leaves.
 * Every route of the tenancy matrix gets exercised along the way.
 */

const savedAssets = assetTracker();

afterEach(async () => {
  await savedAssets.flush();
});

describe("scenario: staffing the restaurant", () => {
  it("invites, accepts, raises, creates, and offboards staff through the api", async () => {
    const owner = await createTenantWithSession(testDb);
    const organizationId = owner.organization.id;
    const workspaceId = owner.workspace.id;

    // The owner invites two people by email; email casing does not matter.
    const invitee = await signUpPersona();
    const decliner = await signUpPersona();
    const extraEmail = `extra-${invitee.credentials.username}@example.com`;

    for (const email of [
      invitee.credentials.email.toUpperCase(),
      decliner.credentials.email,
      extraEmail,
    ]) {
      const sent = await app.request("/api/v1/organization/invitations", {
        method: "POST",
        headers: { ...jsonHeaders(), cookie: owner.cookie, "x-organization-id": organizationId },
        body: JSON.stringify({ invitedUserEmail: email }),
      });
      expect(sent.status).toBe(201);
      expect((await jsonBody<{ invitation: { status: string } }>(sent)).invitation.status).toBe("pending");
    }

    // The invitees see their pending invitations in the session-scoped inbox.
    const inbox = await app.request("/api/v1/invitations?status=pending", {
      headers: { cookie: invitee.cookie },
    });
    expect(inbox.status).toBe(200);
    const inviteeInbox = await jsonBody<{
      invitations: Array<{ invitation: { id: string; invitedUserEmail: string }; organization: { id: string } }>;
    }>(inbox);
    expect(inviteeInbox.invitations).toHaveLength(1);
    expect(inviteeInbox.invitations[0]?.invitation.invitedUserEmail).toBe(invitee.credentials.email);
    expect(inviteeInbox.invitations[0]?.organization.id).toBe(organizationId);
    const inviteeInvitationId = inviteeInbox.invitations[0]?.invitation.id as string;

    const declinerInboxResponse = await app.request("/api/v1/invitations?status=pending", {
      headers: { cookie: decliner.cookie },
    });
    const declinerInbox = await jsonBody<{
      invitations: Array<{ invitation: { id: string } }>;
    }>(declinerInboxResponse);
    expect(declinerInbox.invitations).toHaveLength(1);
    const declinerInvitationId = declinerInbox.invitations[0]?.invitation.id as string;

    // One invitee turns the offer down.
    const declined = await app.request(
      `/api/v1/organizations/${organizationId}/invitations/${declinerInvitationId}/decline`,
      { method: "POST", headers: { ...jsonHeaders(), cookie: decliner.cookie } },
    );
    expect(declined.status).toBe(200);
    expect((await jsonBody<{ invitation: { status: string } }>(declined)).invitation.status).toBe(
      "declined",
    );

    // ...and the owner takes back the extra invitation.
    const organizationInvitations = await app.request("/api/v1/organization/invitations", {
      headers: { cookie: owner.cookie, "x-organization-id": organizationId },
    });
    expect(organizationInvitations.status).toBe(200);
    const invitations = await jsonBody<{
      invitations: Array<{ invitation: { id: string; invitedUserEmail: string } }>;
    }>(organizationInvitations);
    const extraInvitation = invitations.invitations.find(
      (row) => row.invitation.invitedUserEmail === extraEmail,
    );
    expect(extraInvitation).toBeTruthy();
    const revoked = await app.request(
      `/api/v1/organization/invitations/${extraInvitation?.invitation.id}/revoke`,
      {
        method: "POST",
        headers: { ...jsonHeaders(), cookie: owner.cookie, "x-organization-id": organizationId },
      },
    );
    expect(revoked.status).toBe(200);
    expect((await jsonBody<{ invitation: { status: string } }>(revoked)).invitation.status).toBe(
      "revoked",
    );

    // The invitee accepts: organization membership, no workspace access yet.
    const accepted = await app.request(
      `/api/v1/organizations/${organizationId}/invitations/${inviteeInvitationId}/accept`,
      { method: "POST", headers: { ...jsonHeaders(), cookie: invitee.cookie } },
    );
    expect(accepted.status).toBe(200);
    const acceptedBody = await jsonBody<{
      invitation: { status: string };
      member: { role: string };
    }>(accepted);
    expect(acceptedBody.invitation.status).toBe("accepted");
    expect(acceptedBody.member.role).toBe("member");

    // The owner reviews the members and raises the invitee in the organization.
    const members = await app.request(`/api/v1/organizations/${organizationId}/members`, {
      headers: { cookie: owner.cookie },
    });
    expect(members.status).toBe(200);
    const memberList = await jsonBody<{
      members: Array<{ member: { id: string; userId: string; role: string } }>;
    }>(members);
    const inviteeOrgMember = memberList.members.find(
      (row) => row.member.userId === invitee.user.id,
    );
    expect(inviteeOrgMember?.member.role).toBe("member");
    const inviteeOrgMemberId = inviteeOrgMember?.member.id as string;

    const promotedInOrg = await app.request(
      `/api/v1/organizations/${organizationId}/members/${inviteeOrgMemberId}`,
      {
        method: "PATCH",
        headers: { ...jsonHeaders(), cookie: owner.cookie },
        body: JSON.stringify({ role: "admin" }),
      },
    );
    expect(promotedInOrg.status).toBe(200);
    expect(
      (await jsonBody<{ member: { role: string } }>(promotedInOrg)).member.role,
    ).toBe("admin");

    // Organization admin still needs a workspace membership row to touch the
    // workspace: the catalog stays forbidden.
    const forbidden = await app.request("/api/v1/workspace/catalog/categories", {
      headers: {
        cookie: invitee.cookie,
        ...tenantHeaders(organizationId, workspaceId),
      },
    });
    expect(forbidden.status).toBe(403);

    // The owner adds them to the workspace as a plain member first.
    const added = await app.request(`/api/v1/workspaces/${workspaceId}/members`, {
      method: "POST",
      headers: { ...jsonHeaders(), cookie: owner.cookie },
      body: JSON.stringify({ userId: invitee.user.id }),
    });
    expect(added.status).toBe(201);
    const inviteeWorkspaceMemberId = (
      await jsonBody<{ member: { id: string; role: string } }>(added)
    ).member.id;

    const stillForbidden = await app.request("/api/v1/workspace/catalog/categories", {
      headers: {
        cookie: invitee.cookie,
        ...tenantHeaders(organizationId, workspaceId),
      },
    });
    expect(stillForbidden.status).toBe(403);

    // Raised to workspace admin, the invitee can now build the menu...
    const raised = await app.request(
      `/api/v1/workspaces/${workspaceId}/members/${inviteeWorkspaceMemberId}`,
      {
        method: "PATCH",
        headers: { ...jsonHeaders(), cookie: owner.cookie },
        body: JSON.stringify({ role: "admin" }),
      },
    );
    expect(raised.status).toBe(200);

    const category = await app.request("/api/v1/workspace/catalog/categories", {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        cookie: invitee.cookie,
        ...tenantHeaders(organizationId, workspaceId),
      },
      body: JSON.stringify({ name: "Staff Picks" }),
    });
    expect(category.status).toBe(201);

    // ...and, as organization admin, create a staff account directly.
    const staffCredentials = {
      name: "Line Cook",
      email: `staff-${invitee.credentials.username}@example.com`,
      password: "starter-password",
      username: `staff_${invitee.credentials.username}`,
      firstName: "Line",
      lastName: "Cook",
      workspaceId,
    };
    const createdUser = await app.request("/api/v1/organization/users", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie: invitee.cookie, "x-organization-id": organizationId },
      body: JSON.stringify(staffCredentials),
    });
    expect(createdUser.status).toBe(201);
    const staffBody = await jsonBody<{
      user: { id: string };
      member: { role: string };
      workspaceMember: { role: string } | null;
    }>(createdUser);
    expect(staffBody.member.role).toBe("member");
    expect(staffBody.workspaceMember?.role).toBe("member");
    const staffUserId = staffBody.user.id;

    // The created staff member signs in with the given password.
    const staffCookie = await signInPersona(
      staffCredentials.email,
      staffCredentials.password,
    );

    // A plain member gets a session-scoped profile view and the workspace feed...
    const staffProfile = await app.request("/api/v1/users/info", {
      headers: { cookie: staffCookie },
    });
    expect(staffProfile.status).toBe(200);
    expect((await jsonBody<{ user: { id: string } }>(staffProfile)).user.id).toBe(staffUserId);

    const staffImageForm = new FormData();
    staffImageForm.append("image", pngFile("avatar.png"), "avatar.png");
    const staffImage = await app.request("/api/v1/users/image", {
      method: "PUT",
      headers: { cookie: staffCookie },
      body: staffImageForm,
    });
    expect(staffImage.status).toBe(200);
    const staffImageBody = await jsonBody<{ user: { image: string } }>(staffImage);
    savedAssets.track(staffImageBody.user.image);
    expect(staffImageBody.user.image).toMatch(/^users\/images\/.+\.png$/);

    const staffInfo = await app.request("/api/v1/users/info", {
      method: "PATCH",
      headers: { ...jsonHeaders(), cookie: staffCookie },
      body: JSON.stringify({ name: "Line Cook senior" }),
    });
    expect(staffInfo.status).toBe(200);

    const staffActivity = await app.request("/api/v1/workspace/activity", {
      headers: {
        cookie: staffCookie,
        ...tenantHeaders(organizationId, workspaceId),
      },
    });
    expect(staffActivity.status).toBe(200);

    // ...but cannot create users themselves (plain organization member).
    const staffCreatesUser = await app.request("/api/v1/organization/users", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie: staffCookie, "x-organization-id": organizationId },
      body: JSON.stringify(staffCredentials),
    });
    expect(staffCreatesUser.status).toBe(403);

    // The staff member signs in on a second device and manages sessions.
    const staffCookieB = await signInPersona(
      staffCredentials.email,
      staffCredentials.password,
    );
    const sessions = await app.request("/api/v1/auth/sessions", {
      headers: { cookie: staffCookieB },
    });
    expect(sessions.status).toBe(200);
    const sessionList = await jsonBody<{
      sessions: Array<{ id: string; isCurrent: boolean }>;
    }>(sessions);
    expect(sessionList.sessions).toHaveLength(2);
    const staleSessionId = sessionList.sessions.find(
      (session) => !session.isCurrent,
    )?.id;
    expect(staleSessionId).toBeTruthy();

    const revokedSession = await app.request("/api/v1/auth/sessions/revoke", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie: staffCookieB },
      body: JSON.stringify({ id: staleSessionId }),
    });
    expect(revokedSession.status).toBe(200);
    expect((await jsonBody<{ success: boolean }>(revokedSession)).success).toBe(true);

    const staleCookieCheck = await app.request("/api/v1/auth/sessions", {
      headers: { cookie: staffCookie },
    });
    expect(staleCookieCheck.status).toBe(401);

    // Password rotation: the old password stops working immediately.
    const newPassword = "rotated-password";
    const changed = await app.request("/api/v1/auth/change-password", {
      method: "POST",
      headers: { ...jsonHeaders(), cookie: staffCookieB },
      body: JSON.stringify({
        currentPassword: staffCredentials.password,
        newPassword,
      }),
    });
    expect(changed.status).toBe(200);

    const oldPassword = await app.request("/api/v1/auth/sign-in/email", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        email: staffCredentials.email,
        password: staffCredentials.password,
      }),
    });
    expect(oldPassword.status).toBe(401);
    const staffCookieC = await signInPersona(staffCredentials.email, newPassword);
    expect(staffCookieC).toBeTruthy();

    // Offboarding: the staff member leaves the workspace themselves.
    const left = await app.request(`/api/v1/workspaces/${workspaceId}/members/me`, {
      method: "DELETE",
      headers: { cookie: staffCookieC },
    });
    expect(left.status).toBe(200);

    // The owner then removes their organization membership entirely.
    const membersAfterStaff = await app.request(
      `/api/v1/organizations/${organizationId}/members`,
      { headers: { cookie: owner.cookie } },
    );
    const memberListAfterStaff = await jsonBody<{
      members: Array<{ member: { id: string; userId: string } }>;
    }>(membersAfterStaff);
    const staffOrgMember = memberListAfterStaff.members.find(
      (row) => row.member.userId === staffUserId,
    );
    expect(staffOrgMember).toBeTruthy();
    const removedStaff = await app.request(
      `/api/v1/organizations/${organizationId}/members/${staffOrgMember?.member.id}`,
      { method: "DELETE", headers: { cookie: owner.cookie } },
    );
    expect(removedStaff.status).toBe(200);

    // The raised workspace admin gets offboarded by the owner as well.
    const removedInvitee = await app.request(
      `/api/v1/workspaces/${workspaceId}/members/${inviteeWorkspaceMemberId}`,
      { method: "DELETE", headers: { cookie: owner.cookie } },
    );
    expect(removedInvitee.status).toBe(200);
    const inviteeAfterRemoval = await app.request(
      "/api/v1/workspace/catalog/categories",
      {
        headers: {
          cookie: invitee.cookie,
          ...tenantHeaders(organizationId, workspaceId),
        },
      },
    );
    expect(inviteeAfterRemoval.status).toBe(403);

    // Signing out ends the session for good.
    const signedOut = await app.request("/api/v1/auth/sign-out", {
      method: "POST",
      headers: { cookie: staffCookieC },
    });
    expect(signedOut.status).toBe(200);
    const afterSignOut = await app.request("/api/v1/users/info", {
      headers: { cookie: staffCookieC },
    });
    expect(afterSignOut.status).toBe(401);
  });
});
