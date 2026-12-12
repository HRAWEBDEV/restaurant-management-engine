import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { IdempotencyKeysService } from "../idempotencyKeysService";

const service = new IdempotencyKeysService(testDb);

describe("IdempotencyKeysService", () => {
  it("claims a key once and replays the stored response for retries", async () => {
    const tenant = await createTenant(testDb);
    const props = {
      workspaceId: tenant.workspace.id,
      key: `retry-${Math.random().toString(36).slice(2)}`,
      requestHash: "a".repeat(64),
    };

    expect(await service.claim(props)).toEqual({ kind: "claimed" });

    // A different fingerprint on the same key is key reuse.
    expect(await service.claim({ ...props, requestHash: "b".repeat(64) })).toEqual({
      kind: "mismatch",
    });

    // Before the response is stored, a matching retry is in flight.
    expect(await service.claim(props)).toEqual({ kind: "in_progress" });

    await service.store({
      ...props,
      responseStatus: 200,
      responseBody: { order: { id: "x" } },
    });

    const replay = await service.claim(props);
    expect(replay.kind).toBe("replay");
    expect(
      replay.kind === "replay" ? replay.responseBody : null,
    ).toEqual({ order: { id: "x" } });
  });

  it("scopes claims per workspace", async () => {
    const tenantA = await createTenant(testDb);
    const tenantB = await createTenant(testDb);
    const key = `shared-${Math.random().toString(36).slice(2)}`;

    const aClaim = await service.claim({
      workspaceId: tenantA.workspace.id,
      key,
      requestHash: "c".repeat(64),
    });
    expect(aClaim).toEqual({ kind: "claimed" });

    // The same key in another workspace is independent.
    const bClaim = await service.claim({
      workspaceId: tenantB.workspace.id,
      key,
      requestHash: "c".repeat(64),
    });
    expect(bClaim).toEqual({ kind: "claimed" });
  });

  it("never overwrites a stored response on a later store", async () => {
    const tenant = await createTenant(testDb);
    const props = {
      workspaceId: tenant.workspace.id,
      key: `store-${Math.random().toString(36).slice(2)}`,
      requestHash: "d".repeat(64),
    };

    await service.claim(props);
    await service.store({
      ...props,
      responseStatus: 201,
      responseBody: { first: true },
    });

    // A different fingerprint's store is filtered out by the where clause.
    await service.store({
      ...props,
      requestHash: "e".repeat(64),
      responseStatus: 400,
      responseBody: { hijack: true },
    });

    const replay = await service.claim(props);
    expect(replay.kind).toBe("replay");
    expect(
      replay.kind === "replay" ? replay.responseStatus : null,
    ).toBe(201);
  });
});
