import type { Namespace } from 'socket.io';

import type {
  OfferUpdatedPayload,
  RealtimeEmitter,
  ThreadLockedPayload
} from '../../services/realtimeEmitter.js';

export class SocketIoRealtimeEmitter implements RealtimeEmitter {
  constructor(private readonly chatNamespace: Namespace) {}

  async emitNewMessage(threadId: string, message: Record<string, unknown>): Promise<void> {
    this.chatNamespace.to(`thread:${threadId}`).emit('new_message', message);
  }

  async emitOfferUpdated(threadId: string, payload: OfferUpdatedPayload): Promise<void> {
    this.chatNamespace.to(`thread:${threadId}`).emit('offer_updated', payload);
  }

  async emitThreadLocked(threadId: string, payload: ThreadLockedPayload): Promise<void> {
    this.chatNamespace.to(`thread:${threadId}`).emit('thread_locked', payload);
  }

  async emitNotification(userId: string, payload: Record<string, unknown>): Promise<void> {
    this.chatNamespace.to(`user:${userId}`).emit('notification', payload);
  }

  async revokeUserSockets(userId: string, code: string): Promise<void> {
    const room = `user:${userId}`;
    this.chatNamespace.to(room).emit('connection_revoked', { code });
    const sockets = await this.chatNamespace.in(room).fetchSockets();
    for (const sock of sockets) {
      sock.disconnect(true);
    }
  }
}
