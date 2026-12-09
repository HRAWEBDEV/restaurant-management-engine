import { z } from "@hono/zod-openapi";
import { and, desc, eq, lt } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import {
  activityLogs,
  selectActivityLogSchema,
  type ActivityLog,
} from "../db/schemas/activityLogs";

const defaultActivityFeedLimit = 50;
const maxActivityFeedLimit = 100;

type GetWorkspaceActivityProps = {
  workspaceId: string;
  /** Optional entity filter; both halves are independently filterable. */
  entityType?: string;
  entityId?: string;
  /** Cursor: only rows with a smaller id are returned (the next page). */
  before?: number;
  limit?: number;
};

const getWorkspaceActivityResponseSchema = z.object({
  activity: z.array(selectActivityLogSchema),
});

type GetWorkspaceActivityResponse = z.infer<
  typeof getWorkspaceActivityResponseSchema
>;

/**
 * Read access to the append-only activity log. Writes stay with
 * `ActivityLogger` on each mutation's transaction; this service only feeds
 * the workspace-scoped activity feed — the audit context clients fetch after
 * receiving a domain event notification.
 *
 * Rows without a workspace (organization-level audit, e.g. organization
 * creation) never appear in a workspace feed. Every query is scoped by
 * `workspaceId`; permissions are enforced by the route layer.
 */
class ActivityLogsService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Returns the workspace's audit rows, newest first, optionally filtered to
   * one entity and paginated with the `before` cursor (the last-seen id from
   * the previous page — never a count, so a concurrent insert cannot shift a
   * page's contents).
   */
  async getWorkspaceActivity(
    props: GetWorkspaceActivityProps,
  ): Promise<GetWorkspaceActivityResponse> {
    const conditions = [eq(activityLogs.workspaceId, props.workspaceId)];

    if (props.entityType !== undefined) {
      conditions.push(eq(activityLogs.entityType, props.entityType));
    }

    if (props.entityId !== undefined) {
      conditions.push(eq(activityLogs.entityId, props.entityId));
    }

    if (props.before !== undefined) {
      conditions.push(lt(activityLogs.id, props.before));
    }

    const limit = Math.min(
      props.limit ?? defaultActivityFeedLimit,
      maxActivityFeedLimit,
    );

    const activity = await this.db
      .select()
      .from(activityLogs)
      .where(and(...conditions))
      .orderBy(desc(activityLogs.id))
      .limit(limit);

    return { activity };
  }
}

export type { GetWorkspaceActivityProps, GetWorkspaceActivityResponse };
export {
  ActivityLogsService,
  getWorkspaceActivityResponseSchema,
  maxActivityFeedLimit,
};
