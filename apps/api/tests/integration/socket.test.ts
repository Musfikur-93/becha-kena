import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { io as createClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { attachChatSocketServer, type AttachedSocketServer } from '../../src/api/sockets/index.js';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { getRedis } from '../../src/config/redis.js';
import { InMemoryQueueProducer, QUEUE_NAMES, setQueueProducer } from '../../src/jobs/queues.js';
import { Category, ChatThread, Listing, User } from '../../src/models/index.js';
import { runSeed } from '../../src/scripts/seed.js';
import { getRealtimeEmitter } from '../../src/services/realtimeEmitter.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../../src/services/token.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B15: Socket.io /chat Real-Time Layer & Ban Revocation', () => {
  const queueProducer = new InMemoryQueueProducer();
  let httpServer: http.Server;
  let socketServer: AttachedSocketServer;
  let baseUrl: string;
  const openClients: ClientSocket[] = [];

  function trackClient(client: ClientSocket): ClientSocket {
    openClients.push(client);
    return client;
  }

  beforeAll(async () => {
    await connectTestDb();
    setupTestRedis();
    setQueueProducer(queueProducer);

    const app = createApp();
    httpServer = http.createServer(app);
    socketServer = attachChatSocketServer(httpServer, { useRedisAdapter: false });

    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}/chat`;
  });

  beforeEach(async () => {
    for (const c of openClients.splice(0, openClients.length)) {
      c.disconnect();
    }
    await clearTestDb();
    await clearTestRedis();
    queueProducer.clear();
    await runSeed();
  });

  afterAll(async () => {
    for (const c of openClients.splice(0, openClients.length)) {
      c.disconnect();
    }
    await socketServer.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    setQueueProducer(null);
    teardownTestRedis();
    await disconnectTestDb();
  });

  async function seedThread() {
    const seller = await User.create({
      phoneNumber: '+8801711223344',
      sellerProfile: { displayName: 'Socket Seller', kycStatus: 'verified', isSellerVerified: true }
    });
    const buyer = await User.create({
      phoneNumber: '+8801811223344',
      sellerProfile: { displayName: 'Socket Buyer', kycStatus: 'pending', isSellerVerified: false }
    });
    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    const listing = await Listing.create({
      sellerId: seller._id,
      categoryId: mobiles?._id,
      title: 'Nintendo Switch OLED',
      description: 'Almost new console with Dock and original Joy-Con controllers.',
      condition: 'used_like_new',
      price: 34000,
      contactPhone: '+8801711223344',
      location: { type: 'Point', coordinates: [90.4125, 23.7925] },
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
      images: [
        {
          cdnUrl: `${config.CDN_BASE_URL}/listings/seed/a.webp`,
          r2Key: 'listings/seed/a.webp',
          sortOrder: 0,
          ocrFlagged: false
        },
        {
          cdnUrl: `${config.CDN_BASE_URL}/listings/seed/b.webp`,
          r2Key: 'listings/seed/b.webp',
          sortOrder: 1,
          ocrFlagged: false
        }
      ],
      coverImageUrl: `${config.CDN_BASE_URL}/listings/seed/a.webp`,
      sellerSnapshot: { displayName: 'Socket Seller', isSellerVerified: true, trustScore: 4.9 },
      status: 'active',
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
    });
    const thread = await ChatThread.create({
      listingId: listing._id,
      buyerId: buyer._id,
      sellerId: seller._id,
      listingSnapshot: {
        title: listing.title,
        price: listing.price,
        thumbnail: listing.coverImageUrl,
        status: 'active'
      }
    });
    return {
      seller,
      buyer,
      thread,
      sellerToken: signAccessToken({ userId: seller._id.toString(), role: 'USER', isSellerVerified: true }),
      buyerToken: signAccessToken({ userId: buyer._id.toString(), role: 'USER', isSellerVerified: false })
    };
  }

  function connectWithCookie(token?: string): Promise<ClientSocket> {
    return new Promise((resolve, reject) => {
      const client = trackClient(
        createClient(baseUrl, {
          path: '/socket.io',
          transports: ['websocket'],
          autoConnect: false,
          ...(token ? { extraHeaders: { cookie: `${ACCESS_COOKIE_NAME}=${token}` } } : {})
        })
      );
      client.once('connect', () => resolve(client));
      client.once('connect_error', (err) => reject(err));
      client.connect();
    });
  }

  it('rejects unauthenticated handshake without cookie', async () => {
    await expect(connectWithCookie()).rejects.toThrow(/UNAUTHORIZED/);
  });

  it('exchanges real-time messages between connected clients, rejects URL via ACK without broadcasting, enqueues offline push, and revokes banned sockets', async () => {
    const { seller, buyer, thread, sellerToken, buyerToken } = await seedThread();
    const threadId = thread._id.toString();

    const buyerSock = await connectWithCookie(buyerToken);
    expect(await getRedis().sismember('online_users', buyer._id.toString())).toBe(1);

    // Join thread
    const joinBuyer = await new Promise<{ success: boolean }>((resolve) => {
      buyerSock.emit('join_thread', { threadId }, (ack: { success: boolean }) => resolve(ack));
    });
    expect(joinBuyer.success).toBe(true);

    // Seller is offline -> buyer sends message -> ACK success + push job queued
    const msgToOfflineSeller = await new Promise<{ success: boolean; data: { body: string } }>(
      (resolve) => {
        buyerSock.emit(
          'send_message',
          {
            threadId,
            clientMessageId: crypto.randomUUID(),
            type: 'TEXT',
            body: 'Hello, still available?'
          },
          (ack: { success: boolean; data: { body: string } }) => resolve(ack)
        );
      }
    );
    expect(msgToOfflineSeller.success).toBe(true);
    expect(
      queueProducer.jobs.some(
        (j) => j.queueName === QUEUE_NAMES.NOTIFICATION_PUSH && j.data['userId'] === seller._id.toString()
      )
    ).toBe(true);

    // Seller connects + joins thread -> receives real-time new_message
    const sellerSock = await connectWithCookie(sellerToken);
    await new Promise<void>((resolve) => {
      sellerSock.emit('join_thread', { threadId }, () => resolve());
    });

    const receivedPromise = new Promise<{ body: string; moderationFlag: string }>((resolve) => {
      sellerSock.once('new_message', (msg) => resolve(msg));
    });

    await new Promise<void>((resolve) => {
      buyerSock.emit(
        'send_message',
        {
          threadId,
          clientMessageId: crypto.randomUUID(),
          type: 'TEXT',
          body: 'Can we meet at Banani today?'
        },
        () => resolve()
      );
    });

    const broadcastMsg = await receivedPromise;
    expect(broadcastMsg.body).toBe('Can we meet at Banani today?');
    expect(broadcastMsg.moderationFlag).toBe('CLEAN');

    // Blocked URL -> ACK error with blocked: true, NO broadcast on sellerSock
    let leaked = false;
    sellerSock.once('new_message', () => {
      leaked = true;
    });

    const blockedAck = await new Promise<{
      success: false;
      error: { code: string; blocked?: boolean };
    }>((resolve) => {
      buyerSock.emit(
        'send_message',
        {
          threadId,
          clientMessageId: crypto.randomUUID(),
          type: 'TEXT',
          body: 'Open https://phish.example.com'
        },
        (ack: { success: false; error: { code: string; blocked?: boolean } }) => resolve(ack)
      );
    });
    expect(blockedAck.success).toBe(false);
    expect(blockedAck.error.code).toBe('PROHIBITED_CONTENT_DETECTED');
    expect(blockedAck.error.blocked).toBe(true);
    expect(leaked).toBe(false);

    // revokeUserSockets emits connection_revoked and force-disconnects buyerSock
    const revokedPromise = new Promise<{ code: string }>((resolve) => {
      buyerSock.once('connection_revoked', (p) => resolve(p));
    });
    const disconnectedPromise = new Promise<void>((resolve) => {
      buyerSock.once('disconnect', () => resolve());
    });

    await getRealtimeEmitter().revokeUserSockets(
      buyer._id.toString(),
      'ACCOUNT_SUSPENDED_OR_BANNED'
    );

    const revokedPayload = await revokedPromise;
    await disconnectedPromise;
    expect(revokedPayload.code).toBe('ACCOUNT_SUSPENDED_OR_BANNED');
  });
});
