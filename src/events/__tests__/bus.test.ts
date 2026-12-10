import { afterEach, describe, expect, it } from "bun:test";
import type { DomainEvent } from "../../db/schemas/domainEvents";
import {
  dispatchDomainEvent,
  resetEventBus,
  subscribeToEventBus,
} from "../bus";

function makeEvent(seq: number): DomainEvent {
  return {
    seq,
    organizationId: "00000000-0000-4000-8000-000000000001",
    workspaceId: "00000000-0000-4000-8000-000000000002",
    type: "catalog.category.created",
    payload: { categoryId: "cat" },
    actorUserId: null,
    occurredAt: new Date("2026-12-09T00:00:00Z"),
  };
}

describe("post-commit event bus", () => {
  afterEach(() => {
    resetEventBus();
  });

  it("delivers a dispatched event to every subscriber", async () => {
    const received: number[] = [];
    subscribeToEventBus((event) => {
      received.push(event.seq);
    });
    subscribeToEventBus((event) => {
      received.push(event.seq * 100);
    });

    dispatchDomainEvent(makeEvent(1));

    expect(received).toEqual([1, 100]);
  });

  it("isolates a throwing (sync and async) subscriber from the rest", async () => {
    const received: number[] = [];
    subscribeToEventBus(() => {
      throw new Error("sync subscriber failure");
    });
    subscribeToEventBus(async () => {
      throw new Error("async subscriber failure");
    });
    subscribeToEventBus((event) => {
      received.push(event.seq);
    });

    expect(() => dispatchDomainEvent(makeEvent(2))).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(received).toEqual([2]);
  });

  it("stops delivering after unsubscribe", () => {
    const received: number[] = [];
    const unsubscribe = subscribeToEventBus((event) => {
      received.push(event.seq);
    });

    dispatchDomainEvent(makeEvent(3));
    unsubscribe();
    dispatchDomainEvent(makeEvent(4));

    expect(received).toEqual([3]);
  });
});
