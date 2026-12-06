import { z } from "@hono/zod-openapi";
import { eq, sql } from "drizzle-orm";
import {
  account,
  selectUserSchema,
  signUpWithEmailSchema,
  user,
} from "../../auth-schema";
import type { DBExecutor } from "../db/connect";
import {
  selectOrganizationMemberSchema,
} from "../db/schemas/organizationMembers";
import {
  selectWorkspaceMemberSchema,
  type WorkspaceMember,
} from "../db/schemas/workspaceMembers";
import { workspaces } from "../db/schemas/workspaces";
import { ActivityLogger } from "./activityLoggerService";
import { organizationMemberActivity } from "../utils/activityDefinitions";
import { ConflictError } from "../utils/ConflictError";
import { isUniqueViolation } from "../utils/dbErrors";
import { InternalError } from "../utils/InternalError";
import { NotFoundError } from "../utils/NotFoundError";
import { hashPassword } from "better-auth/crypto";
import { OrganizationMembersService } from "./organizationMembersService";
import { UsersService } from "./usersService";
import { WorkspaceMembersService } from "./workspaceMembersService";

/**
 * Same field validation as the self sign-up, plus the optional workspace to
 * join. The password is the initial one set by the creating user; the account
 * holder signs in with it and can change it later.
 *
 * The example is overridden on the extended schema (the sign-up example comes
 * from the generated auth-schema and must not be edited there): without it
 * Swagger UI's request sample omits workspaceId, hiding the field.
 */
const createOrganizationUserSchema = signUpWithEmailSchema
  .extend({
    workspaceId: z.uuid().optional().openapi({
      description:
        "Optional workspace of the active organization; the created user is added to it as a plain member.",
      example: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    }),
  })
  .openapi({
    example: {
      name: "Jane Doe",
      email: "jane@example.com",
      password: "supersecret",
      username: "jane.doe",
      firstName: "Jane",
      lastName: "Doe",
      workspaceId: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    },
  });

type CreateOrganizationUserInput = z.infer<typeof createOrganizationUserSchema>;

type CreateOrganizationUserProps = CreateOrganizationUserInput & {
  organizationId: string;
  createdBy: string;
};

const createOrganizationUserResponseSchema = z.object({
  user: selectUserSchema,
  member: selectOrganizationMemberSchema,
  workspaceMember: selectWorkspaceMemberSchema.nullable(),
});

type CreateOrganizationUserResponse = z.infer<
  typeof createOrganizationUserResponseSchema
>;

/**
 * Orchestration service for creating a user on behalf of an organization:
 * inserts the identity (user + credential account) and the organization
 * membership — plus an optional workspace membership — in one transaction,
 * with the `member.created` audit row. The `workspace_member.created` audit
 * row is written by `WorkspaceMembersService.addWorkspaceMember`.
 *
 * Direct inserts (not `auth.api`) keep user, account, memberships, and audit
 * rows atomic: Better Auth's api runs on the shared db handle and cannot join
 * the caller's transaction. The hashed password uses Better Auth's default
 * hash, so the created user signs in through the standard email/password flow.
 *
 * Accepts either the shared db instance or a transaction executor, so the same
 * service can be reused inside `db.transaction(...)` blocks.
 */
class OrganizationUsersService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Creates a user account and joins it to the organization as plain `member`.
   * When `workspaceId` is given, the user is also added to that workspace as
   * plain `member` — the workspace must belong to the organization.
   *
   * The creating user is set from the session by the route layer. An email or
   * username that already belongs to a user raises `ConflictError`; a
   * workspace outside the organization (or missing) raises `NotFoundError`.
   * The membership unique index is the concurrency backstop, so a race on
   * email, username, or membership also surfaces as `ConflictError`.
   */
  async createOrganizationUser(
    props: CreateOrganizationUserProps,
  ): Promise<CreateOrganizationUserResponse> {
    const email = props.email.trim().toLowerCase();

    const [existingByEmail] = await this.db
      .select({ id: user.id })
      .from(user)
      .where(sql`lower(${user.email}) = ${email}`)
      .limit(1);

    if (existingByEmail) {
      throw new ConflictError("a user with this email already exists");
    }

    if (props.username) {
      const username = props.username.toLowerCase();

      const [existingByUsername] = await this.db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.username, username))
        .limit(1);

      if (existingByUsername) {
        throw new ConflictError("username is already taken");
      }
    }

    let workspace: { id: string; organizationId: string } | undefined;

    if (props.workspaceId) {
      const [foundWorkspace] = await this.db
        .select({
          id: workspaces.id,
          organizationId: workspaces.organizationId,
        })
        .from(workspaces)
        .where(eq(workspaces.id, props.workspaceId))
        .limit(1);

      if (!foundWorkspace || foundWorkspace.organizationId !== props.organizationId) {
        throw new NotFoundError("workspace not found");
      }

      workspace = foundWorkspace;
    }

    // Snapshot label for the audit row; survives later user renames/deletes.
    const { user: actor } = await new UsersService(this.db).getUserById({
      id: props.createdBy,
    });
    const actorLabel = actor?.name ?? "unknown user";

    const passwordHash = await hashPassword(props.password);
    const now = new Date();
    const userId = crypto.randomUUID();

    try {
      return await this.db.transaction(async (tx) => {
        const [createdUser] = await tx
          .insert(user)
          .values({
            id: userId,
            name: props.name,
            firstName: props.firstName,
            lastName: props.lastName,
            email,
            username: props.username ? props.username.toLowerCase() : null,
            displayUsername: props.username ?? null,
            emailVerified: false,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        if (!createdUser) {
          throw new InternalError("user insert returned no row");
        }

        const [createdAccount] = await tx
          .insert(account)
          .values({
            id: crypto.randomUUID(),
            accountId: userId,
            providerId: "credential",
            userId,
            password: passwordHash,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        if (!createdAccount) {
          throw new InternalError("account insert returned no row");
        }

        const { member } = await new OrganizationMembersService(
          tx,
        ).addOrganizationMember({
          organizationId: props.organizationId,
          userId,
          addedBy: props.createdBy,
        });

        // Written on the same transaction, so the audit row commits or rolls
        // back together with the user and memberships.
        await new ActivityLogger(tx).recordChange(organizationMemberActivity, {
          organizationId: props.organizationId,
          workspaceId: null,
          actor: { userId: props.createdBy, label: actorLabel },
          action: "created",
          entityId: member.id,
          after: member,
        });

        let workspaceMember: WorkspaceMember | null = null;

        if (workspace) {
          const { member: addedWorkspaceMember } = await new WorkspaceMembersService(
            tx,
          ).addWorkspaceMember({
            workspaceId: workspace.id,
            userId,
            addedBy: props.createdBy,
          });

          if (!addedWorkspaceMember) {
            // addWorkspaceMember returns null only when the workspace is
            // missing or the user lacks an organization membership; both were
            // established above on the same transaction.
            throw new InternalError("workspace member insert returned no row");
          }

          workspaceMember = addedWorkspaceMember;
        }

        return { user: createdUser, member, workspaceMember };
      });
    } catch (error) {
      // The user table (email, username), the organization membership, and the
      // workspace membership all carry unique constraints; a violation under
      // concurrency maps to the same conflicts the pre-checks report.
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "a user with this email or username already exists, or is already a member of this organization",
        );
      }

      throw error;
    }
  }
}

export type {
  CreateOrganizationUserInput,
  CreateOrganizationUserProps,
  CreateOrganizationUserResponse,
};
export {
  createOrganizationUserSchema,
  createOrganizationUserResponseSchema,
  OrganizationUsersService,
};
