export interface ThreadLockedPayload {
  threadId: string;
  isLocked: true;
  lockReason: string;
}

export interface OfferUpdatedPayload {
  threadId: string;
  currentOffer: Record<string, unknown> | null;
  listingStatus: string;
}

export interface RealtimeEmitter {
  emitNewMessage(threadId: string, message: Record<string, unknown>): Promise<void>;
  emitOfferUpdated(threadId: string, payload: OfferUpdatedPayload): Promise<void>;
  emitThreadLocked(threadId: string, payload: ThreadLockedPayload): Promise<void>;
  emitNotification(userId: string, payload: Record<string, unknown>): Promise<void>;
  revokeUserSockets(userId: string, code: string): Promise<void>;
}

export interface EmittedEventRecord {
  event: string;
  target: string;
  payload: unknown;
}

export class InMemoryRealtimeEmitter implements RealtimeEmitter {
  public readonly events: EmittedEventRecord[] = [];

  async emitNewMessage(threadId: string, message: Record<string, unknown>): Promise<void> {
    this.events.push({ event: 'new_message', target: threadId, payload: message });
  }

  async emitOfferUpdated(threadId: string, payload: OfferUpdatedPayload): Promise<void> {
    this.events.push({ event: 'offer_updated', target: threadId, payload });
  }

  async emitThreadLocked(threadId: string, payload: ThreadLockedPayload): Promise<void> {
    this.events.push({ event: 'thread_locked', target: threadId, payload });
  }

  async emitNotification(userId: string, payload: Record<string, unknown>): Promise<void> {
    this.events.push({ event: 'notification', target: userId, payload });
  }

  async revokeUserSockets(userId: string, code: string): Promise<void> {
    this.events.push({ event: 'connection_revoked', target: userId, payload: { code } });
  }

  clear(): void {
    this.events.length = 0;
  }
}

let activeEmitter: RealtimeEmitter = new InMemoryRealtimeEmitter();

export function getRealtimeEmitter(): RealtimeEmitter {
  return activeEmitter;
}

export function setRealtimeEmitter(emitter: RealtimeEmitter): void {
  activeEmitter = emitter;
}
