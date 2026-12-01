import type http from 'node:http';

import {
  ERROR_CODES,
  objectIdSchema,
  sendMessageSchema
} from '@becha-kena/shared';
import { createAdapter } from '@socket.io/redis-adapter';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import { ZodError } from 'zod';

import { config } from '../../config/env.js';
import { getRedis, getRedisPubSub } from '../../config/redis.js';
import { ChatMessage, ChatThread } from '../../models/index.js';
import { chatService } from '../../services/chat.service.js';
import {
  InMemoryRealtimeEmitter,
  getRealtimeEmitter,
  setRealtimeEmitter
} from '../../services/realtimeEmitter.js';
import { ACCESS_COOKIE_NAME, verifyAccessToken } from '../../services/token.service.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../utils/logger.js';
import { checkSlidingWindows } from '../middlewares/rateLimit.js';

import { SocketIoRealtimeEmitter } from './emitters.js';

export interface SocketUserData {
  id: string;
  role: string;
  isSellerVerified: boolean;
  deviceId?: string;
}

interface AckErrorEnvelope {
  success: false;
  error: {
    code: string;
    message: string;
    clientMessageId?: string;
    blocked?: boolean;
  };
}

type AckCallback = (res: { success: true; data: unknown } | AckErrorEnvelope) => void;

function parseCookieHeader(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function formatSocketError(err: unknown, clientMessageId?: string): AckErrorEnvelope {
  if (err instanceof AppError) {
    return {
      success: false,
      error: {
        code: err.code,
        message: err.message,
        ...(clientMessageId ? { clientMessageId } : {}),
        ...(err.code === ERROR_CODES.PROHIBITED_CONTENT_DETECTED ? { blocked: true } : {})
      }
    };
  }
  if (err instanceof ZodError) {
    return {
      success: false,
      error: {
        code: ERROR_CODES.VALIDATION_ERROR,
        message: err.issues[0]?.message ?? 'Invalid socket event payload.',
        ...(clientMessageId ? { clientMessageId } : {})
      }
    };
  }
  return {
    success: false,
    error: {
      code: ERROR_CODES.INTERNAL_SERVER_ERROR,
      message: 'An unexpected error occurred processing your event.',
      ...(clientMessageId ? { clientMessageId } : {})
    }
  };
}

async function assertNotBanned(socket: Socket, userId: string): Promise<void> {
  const isBanned = await getRedis().sismember('banned_users', userId);
  if (isBanned) {
    socket.emit('connection_revoked', { code: ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED });
    socket.disconnect(true);
    throw AppError.forbidden(
      'This account has been suspended or banned.',
      ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED
    );
  }
}

export interface AttachedSocketServer {
  io: SocketIOServer;
  close: () => Promise<void>;
}

export function attachChatSocketServer(
  httpServer: http.Server,
  options: { useRedisAdapter?: boolean } = {}
): AttachedSocketServer {
  const io = new SocketIOServer(httpServer, {
    path: '/socket.io',
    cors: {
      origin: config.WEB_ORIGIN,
      credentials: true
    }
  });

  const shouldUseRedisAdapter = options.useRedisAdapter ?? config.NODE_ENV !== 'test';
  if (shouldUseRedisAdapter) {
    const { pub, sub } = getRedisPubSub();
    io.adapter(createAdapter(pub, sub));
  }

  const chatNs = io.of('/chat');
  setRealtimeEmitter(new SocketIoRealtimeEmitter(chatNs));

  chatNs.use(async (socket, next) => {
    try {
      const cookies = parseCookieHeader(socket.handshake.headers.cookie);
      const token = cookies[ACCESS_COOKIE_NAME];
      if (!token) {
        next(new Error(ERROR_CODES.UNAUTHORIZED));
        return;
      }

      const payload = verifyAccessToken(token);
      const isBanned = await getRedis().sismember('banned_users', payload.userId);
      if (isBanned) {
        next(new Error(ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED));
        return;
      }

      socket.data.user = {
        id: payload.userId,
        role: payload.role,
        isSellerVerified: payload.isSellerVerified,
        deviceId: payload.deviceId
      } satisfies SocketUserData;

      next();
    } catch (err) {
      next(err instanceof Error ? err : new Error(ERROR_CODES.UNAUTHORIZED));
    }
  });

  chatNs.on('connection', async (socket) => {
    const user = socket.data.user as SocketUserData | undefined;
    if (!user) {
      socket.disconnect(true);
      return;
    }

    const userId = user.id;
    const redis = getRedis();

    await socket.join(`user:${userId}`);
    const connCount = await redis.incr(`online_count:${userId}`);
    await redis.expire(`online_count:${userId}`, 86_400);
    if (connCount >= 1) {
      await redis.sadd('online_users', userId);
    }

    socket.on('join_thread', async (payload: { threadId?: string }, ack?: AckCallback) => {
      try {
        await assertNotBanned(socket, userId);
        const threadId = objectIdSchema.parse(payload?.threadId);
        const thread = await ChatThread.findById(threadId).select('buyerId sellerId').lean();
        if (!thread) {
          throw AppError.notFound('Chat thread not found.');
        }
        if (
          thread.buyerId.toString() !== userId &&
          thread.sellerId.toString() !== userId
        ) {
          throw AppError.forbidden('You are not a participant in this chat thread.');
        }

        await socket.join(`thread:${threadId}`);
        ack?.({ success: true, data: { threadId, joined: true } });
      } catch (err) {
        ack?.(formatSocketError(err));
      }
    });

    socket.on('send_message', async (payload: Record<string, unknown>, ack?: AckCallback) => {
      const clientMessageId =
        typeof payload?.['clientMessageId'] === 'string'
          ? payload['clientMessageId']
          : undefined;
      try {
        await assertNotBanned(socket, userId);
        const threadId = objectIdSchema.parse(payload?.['threadId']);
        const msgDto = sendMessageSchema.parse(payload);

        const rl = await checkSlidingWindows([
          { key: `rl:chat_msg:user:${userId}`, limit: 30, windowSec: 60 }
        ]);
        if (!rl.allowed) {
          throw AppError.rateLimited(
            'You are sending messages too quickly. Please wait a moment.',
            rl.retryAfterSeconds
          );
        }

        const result = await chatService.sendMessage(userId, threadId, msgDto);
        ack?.({ success: true, data: result.message });
      } catch (err) {
        ack?.(formatSocketError(err, clientMessageId));
      }
    });

    socket.on('typing', async (payload: { threadId?: string }) => {
      try {
        await assertNotBanned(socket, userId);
        const parsedId = objectIdSchema.safeParse(payload?.threadId);
        if (!parsedId.success) return;
        const threadId = parsedId.data;
        if (!socket.rooms.has(`thread:${threadId}`)) return;

        const throttleOk = await redis.set(
          `typing_throttle:${threadId}:${userId}`,
          '1',
          'EX',
          2,
          'NX'
        );
        if (throttleOk === 'OK') {
          socket.to(`thread:${threadId}`).emit('typing', { threadId, userId });
        }
      } catch (err) {
        logger.debug({ err }, 'Ignored typing event error');
      }
    });

    socket.on('mark_read', async (payload: { threadId?: string }, ack?: AckCallback) => {
      try {
        await assertNotBanned(socket, userId);
        const threadId = objectIdSchema.parse(payload?.threadId);
        const thread = await ChatThread.findById(threadId).select('buyerId sellerId').lean();
        if (!thread) {
          throw AppError.notFound('Chat thread not found.');
        }

        const isBuyer = thread.buyerId.toString() === userId;
        const isSeller = thread.sellerId.toString() === userId;
        if (!isBuyer && !isSeller) {
          throw AppError.forbidden('You are not a participant in this chat thread.');
        }

        const now = new Date();
        await Promise.all([
          ChatMessage.updateMany(
            { threadId: thread._id, senderId: { $ne: userId }, readAt: null },
            { $set: { readAt: now } }
          ),
          ChatThread.updateOne(
            { _id: thread._id },
            { $set: isBuyer ? { unreadCountBuyer: 0 } : { unreadCountSeller: 0 } }
          )
        ]);

        chatNs.to(`thread:${threadId}`).emit('messages_read', {
          threadId,
          readerId: userId,
          readAt: now.toISOString()
        });
        ack?.({ success: true, data: { threadId, readAt: now.toISOString() } });
      } catch (err) {
        ack?.(formatSocketError(err));
      }
    });

    socket.on('disconnect', async () => {
      try {
        const remaining = await redis.decr(`online_count:${userId}`);
        if (remaining <= 0) {
          await Promise.all([
            redis.del(`online_count:${userId}`),
            redis.srem('online_users', userId)
          ]);
        }
      } catch (err) {
        logger.debug({ err }, 'Failed clearing socket presence on disconnect');
      }
    });
  });

  return {
    io,
    close: async () => {
      await new Promise<void>((resolve) => {
        io.close(() => resolve());
      });
      if (getRealtimeEmitter() instanceof SocketIoRealtimeEmitter) {
        setRealtimeEmitter(new InMemoryRealtimeEmitter());
      }
    }
  };
}
