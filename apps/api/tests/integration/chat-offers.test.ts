import crypto from 'node:crypto';

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { InMemoryQueueProducer, setQueueProducer } from '../../src/jobs/queues.js';
import { Category, ChatMessage, ChatThread, Listing, User } from '../../src/models/index.js';
import { runSeed } from '../../src/scripts/seed.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../../src/services/token.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B14: Chat REST, Idempotency, Safety Filtering & Atomic Offer Concurrency', () => {
  const queueProducer = new InMemoryQueueProducer();
  const app = createApp();

  beforeAll(async () => {
    await connectTestDb();
    setupTestRedis();
    setQueueProducer(queueProducer);
  });

  beforeEach(async () => {
    await clearTestDb();
    await clearTestRedis();
    queueProducer.clear();
    await runSeed();
  });

  afterAll(async () => {
    setQueueProducer(null);
    teardownTestRedis();
    await disconnectTestDb();
  });

  async function seedListingAndUsers() {
    const seller = await User.create({
      phoneNumber: '+8801711223344',
      sellerProfile: { displayName: 'Offer Seller', kycStatus: 'verified', isSellerVerified: true }
    });
    const buyerA = await User.create({
      phoneNumber: '+8801811223344',
      sellerProfile: { displayName: 'Buyer Alpha', kycStatus: 'pending', isSellerVerified: false }
    });
    const buyerB = await User.create({
      phoneNumber: '+8801911223344',
      sellerProfile: { displayName: 'Buyer Beta', kycStatus: 'pending', isSellerVerified: false }
    });
    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    const listing = await Listing.create({
      sellerId: seller._id,
      categoryId: mobiles?._id,
      title: 'iPhone 13 Pro 128GB Sierra Blue',
      description: 'Mint condition with original box, charger cable, and purchase receipt.',
      condition: 'used_like_new',
      price: 60000,
      isNegotiable: true,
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
      sellerSnapshot: { displayName: 'Offer Seller', isSellerVerified: true, trustScore: 4.7 },
      status: 'active',
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
    });

    const sellerToken = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });
    const buyerAToken = signAccessToken({
      userId: buyerA._id.toString(),
      role: 'USER',
      isSellerVerified: false
    });
    const buyerBToken = signAccessToken({
      userId: buyerB._id.toString(),
      role: 'USER',
      isSellerVerified: false
    });

    return { seller, buyerA, buyerB, listing, sellerToken, buyerAToken, buyerBToken };
  }

  it('creates/deduplicates threads, enforces clientMessageId idempotency, applies safety filters, validates offer bounds, and blocks locked threads', async () => {
    const { buyerA, listing, sellerToken, buyerAToken } = await seedListingAndUsers();

    // Self-chat blocked
    const selfChat = await request(app)
      .post('/api/v1/chats/threads')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`)
      .send({ listingId: listing._id.toString() });
    expect(selfChat.status).toBe(403);

    // Find-or-create thread: first 201, second 200 with same _id
    const t1 = await request(app)
      .post('/api/v1/chats/threads')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAToken}`)
      .send({ listingId: listing._id.toString() });
    expect(t1.status).toBe(201);
    const threadId = t1.body.data._id as string;

    const t2 = await request(app)
      .post('/api/v1/chats/threads')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAToken}`)
      .send({ listingId: listing._id.toString() });
    expect(t2.status).toBe(200);
    expect(t2.body.data._id).toBe(threadId);

    // Same clientMessageId twice -> single DB document
    const clientMsgId = crypto.randomUUID();
    const m1 = await request(app)
      .post(`/api/v1/chats/threads/${threadId}/messages`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAToken}`)
      .send({
        clientMessageId: clientMsgId,
        type: 'TEXT',
        body: 'Is the original box included?'
      });
    expect(m1.status).toBe(201);

    const m2 = await request(app)
      .post(`/api/v1/chats/threads/${threadId}/messages`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAToken}`)
      .send({
        clientMessageId: clientMsgId,
        type: 'TEXT',
        body: 'Is the original box included?'
      });
    expect(m2.status).toBe(201);
    expect(m2.body.data._id).toBe(m1.body.data._id);
    expect(await ChatMessage.countDocuments({ threadId })).toBe(1);

    // Blocked URL & Profanity
    const blockedUrl = await request(app)
      .post(`/api/v1/chats/threads/${threadId}/messages`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAToken}`)
      .send({
        clientMessageId: crypto.randomUUID(),
        type: 'TEXT',
        body: 'visit bit[dot]ly/abc now'
      });
    expect(blockedUrl.status).toBe(400);
    expect(blockedUrl.body.error.code).toBe('PROHIBITED_CONTENT_DETECTED');

    // Soft warning delivered cleanly
    const scamWarn = await request(app)
      .post(`/api/v1/chats/threads/${threadId}/messages`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAToken}`)
      .send({
        clientMessageId: crypto.randomUUID(),
        type: 'TEXT',
        body: 'bKash e advance pathan please'
      });
    expect(scamWarn.status).toBe(201);
    expect(scamWarn.body.data.moderationFlag).toBe('SCAM_WARNING');

    // Offer 5% (3000 on 60000) and 160% (96000) -> 400
    const lowOffer = await request(app)
      .post(`/api/v1/chats/threads/${threadId}/messages`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAToken}`)
      .send({
        clientMessageId: crypto.randomUUID(),
        type: 'OFFER',
        body: 'Offer 3000',
        offerAmount: 3000
      });
    expect(lowOffer.status).toBe(400);

    const highOffer = await request(app)
      .post(`/api/v1/chats/threads/${threadId}/messages`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAToken}`)
      .send({
        clientMessageId: crypto.randomUUID(),
        type: 'OFFER',
        body: 'Offer 96000',
        offerAmount: 96000
      });
    expect(highOffer.status).toBe(400);

    // Seller GET messages resets unreadCountSeller to 0
    const inboxBefore = await ChatThread.findById(threadId).lean();
    expect(inboxBefore?.unreadCountSeller).toBe(2);

    const msgsRes = await request(app)
      .get(`/api/v1/chats/threads/${threadId}/messages`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`);
    expect(msgsRes.status).toBe(200);
    expect(msgsRes.body.data).toHaveLength(2);

    const inboxAfter = await ChatThread.findById(threadId).lean();
    expect(inboxAfter?.unreadCountSeller).toBe(0);
    expect(buyerA._id).toBeDefined();

    // Locked thread rejects new messages with 409
    await ChatThread.updateOne({ _id: threadId }, { $set: { isLocked: true, lockReason: 'ITEM_SOLD' } });
    const lockedSend = await request(app)
      .post(`/api/v1/chats/threads/${threadId}/messages`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAToken}`)
      .send({
        clientMessageId: crypto.randomUUID(),
        type: 'TEXT',
        body: 'Still available?'
      });
    expect(lockedSend.status).toBe(409);
  });

  it(
    'enforces strict mutual exclusion on parallel ACCEPT across competing offers (10/10 runs: 1x200, 1x409, loser superseded)',
    { timeout: 30_000 },
    async () => {
      for (let run = 0; run < 10; run += 1) {
        const { seller, listing, sellerToken, buyerAToken, buyerBToken } =
          await seedListingAndUsers();

        const resThreadA = await request(app)
          .post('/api/v1/chats/threads')
          .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAToken}`)
          .send({ listingId: listing._id.toString() });
        const resThreadB = await request(app)
          .post('/api/v1/chats/threads')
          .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerBToken}`)
          .send({ listingId: listing._id.toString() });

        const threadAId = resThreadA.body.data._id as string;
        const threadBId = resThreadB.body.data._id as string;

        const offerARes = await request(app)
          .post(`/api/v1/chats/threads/${threadAId}/messages`)
          .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerAToken}`)
          .send({
            clientMessageId: crypto.randomUUID(),
            type: 'OFFER',
            body: 'Offer 55,000 BDT',
            offerAmount: 55000
          });
        const offerBRes = await request(app)
          .post(`/api/v1/chats/threads/${threadBId}/messages`)
          .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerBToken}`)
          .send({
            clientMessageId: crypto.randomUUID(),
            type: 'OFFER',
            body: 'Offer 56,000 BDT',
            offerAmount: 56000
          });

        const offerAId = offerARes.body.data.currentOffer.offerId as string;
        const offerBId = offerBRes.body.data.currentOffer.offerId as string;

        // Fire two parallel ACCEPTs targeting the same listing at __v: 0
        const [acceptA, acceptB] = await Promise.all([
          request(app)
            .post(`/api/v1/chats/threads/${threadAId}/offers/${offerAId}/respond`)
            .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`)
            .send({ action: 'ACCEPT', expectedListingVersion: 0 }),
          request(app)
            .post(`/api/v1/chats/threads/${threadBId}/offers/${offerBId}/respond`)
            .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`)
            .send({ action: 'ACCEPT', expectedListingVersion: 0 })
        ]);

        const statuses = [acceptA.status, acceptB.status].sort((a, b) => a - b);
        expect(statuses).toEqual([200, 409]);

        const updatedA = await ChatThread.findById(threadAId).lean();
        const updatedB = await ChatThread.findById(threadBId).lean();
        const offerStates = [updatedA?.currentOffer?.status, updatedB?.currentOffer?.status].sort();
        expect(offerStates).toEqual(['accepted', 'superseded']);

        const reservedListing = await Listing.findById(listing._id).lean();
        expect(reservedListing?.status).toBe('reserved');
        expect(reservedListing?.__v).toBe(1);
        expect(seller._id).toBeDefined();

        // Reset DB between rounds
        await clearTestDb();
        await runSeed();
      }
    }
  );
});
