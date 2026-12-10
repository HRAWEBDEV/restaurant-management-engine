import type { DomainEvent } from "../db/schemas/domainEvents";
import { toDomainEventEnvelope } from "./eventEnvelope";

type SseMessage = {
  id: string;
  event: string;
  data: string;
};

type SseClient = {
  /** Enqueues a message on the client's connection; never blocks the bus. */
  push: (message: SseMessage) => void;
};

const clientsByWorkspace = new Map<string, Set<SseClient>>();

/**
 * Live fan-out registry for the SSE channel: one entry per open
 * `/workspace/events` connection, keyed by workspace. `registerSseClient`
 * returns the detach handle the stream loop must always call (normal end,
 * abort, or write failure) so a closed connection never stays subscribed.
 */
function registerSseClient(workspaceId: string, client: SseClient) {
  let clients = clientsByWorkspace.get(workspaceId);
  if (!clients) {
    clients = new Set<SseClient>();
    clientsByWorkspace.set(workspaceId, clients);
  }
  clients.add(client);

  return () => {
    clients.delete(client);
    if (clients.size === 0) {
      clientsByWorkspace.delete(workspaceId);
    }
  };
}

/** Projects a stored event row into the wire message (`id` = seq cursor). */
function toSseMessage(event: DomainEvent): SseMessage {
  return {
    id: String(event.seq),
    event: event.type,
    data: JSON.stringify(toDomainEventEnvelope(event)),
  };
}

/** Bus subscriber: pushes a committed event to the workspace's clients. */
function fanoutDomainEvent(event: DomainEvent): void {
  const clients = clientsByWorkspace.get(event.workspaceId);
  if (!clients) return;

  const message = toSseMessage(event);
  for (const client of clients) {
    client.push(message);
  }
}

/** Test hook: how many connections a workspace currently has open. */
function countSseWorkspaceClients(workspaceId: string): number {
  return clientsByWorkspace.get(workspaceId)?.size ?? 0;
}

/** Test isolation: detaches every registered connection. */
function resetSseRegistry() {
  clientsByWorkspace.clear();
}

export type { SseClient, SseMessage };
export {
  registerSseClient,
  fanoutDomainEvent,
  toSseMessage,
  countSseWorkspaceClients,
  resetSseRegistry,
};
