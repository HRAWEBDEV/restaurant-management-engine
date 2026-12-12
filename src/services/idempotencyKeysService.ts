import type { DBExecutor } from "../db/connect";
import {
  idempotencyKeys,
  type IdempotencyKey,
} from "../db/schemas/idempotencyKeys";
import { and, eq } from "drizzle-orm";
import { InternalError } from "../utils/InternalError";

type ClaimOutcome =
  | { kind: "claimed" }
  | {
      kind: "replay";
      responseStatus: number;
      responseBody: unknown;
    }
  | { kind: "mismatch" }
  | { kind: "in_progress" };

type StoreProps = {
  workspaceId: string;
  key: string;
  requestHash: string;
  responseStatus: number;
  responseBody: unknown;
};

/**
 * The persistence behind the `Idempotency-Key` header (docs/plan/
 * 04-orders.md): safe retries of mutating requests.
 *
 * Flow: `claim` inserts a claim row before the mutation runs
 * (insert-on-conflict-do-nothing makes exactly one concurrent caller the
 * winner). The winner executes; `store` attaches its response to the
 * claim. Everyone else reads the same row: a different `requestHash` is a
 * key reuse (409), a stored response is replayed verbatim, and a response
 * still being computed is reported as in-flight (409 — the client retries
 * with the same key and then replays).
 */
class IdempotencyKeysService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Claims a key for the given request fingerprint.
   */
  async claim(props: {
    workspaceId: string;
    key: string;
    requestHash: string;
  }): Promise<ClaimOutcome> {
    const inserted = await this.db
      .insert(idempotencyKeys)
      .values({
        workspaceId: props.workspaceId,
        key: props.key,
        requestHash: props.requestHash,
      })
      .onConflictDoNothing()
      .returning();

    if (inserted.length > 0) {
      return { kind: "claimed" };
    }

    const [row] = await this.db
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.workspaceId, props.workspaceId),
          eq(idempotencyKeys.key, props.key),
        ),
      )
      .limit(1);

    if (!row) {
      throw new InternalError("idempotency claim lost its own row");
    }

    if (row.requestHash !== props.requestHash) {
      return { kind: "mismatch" };
    }

    if (row.responseStatus === null) {
      return { kind: "in_progress" };
    }

    return {
      kind: "replay",
      responseStatus: row.responseStatus,
      responseBody: row.responseBody,
    };
  }

  /**
   * Attaches the committed response to a claim this caller owns. A
   * mismatching fingerprint never overwrites — the row belongs to its
   * original request.
   */
  async store(props: StoreProps): Promise<void> {
    await this.db
      .update(idempotencyKeys)
      .set({
        responseStatus: props.responseStatus,
        responseBody: props.responseBody,
      })
      .where(
        and(
          eq(idempotencyKeys.workspaceId, props.workspaceId),
          eq(idempotencyKeys.key, props.key),
          eq(idempotencyKeys.requestHash, props.requestHash),
        ),
      );
  }

  /**
   * Test/admin escape hatch: drops a single key so a replay re-executes.
   */
  async forget(props: { workspaceId: string; key: string }): Promise<void> {
    await this.db
      .delete(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.workspaceId, props.workspaceId),
          eq(idempotencyKeys.key, props.key),
        ),
      );
  }
}

export type { ClaimOutcome, StoreProps, IdempotencyKey };
export { IdempotencyKeysService };
