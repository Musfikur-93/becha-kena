import crypto from 'node:crypto';

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { InMemoryQueueProducer, QUEUE_NAMES, setQueueProducer } from '../../src/jobs/queues.js';
import { processListingModerationJob } from '../../src/jobs/workers/listingModeration.worker.js';
import {
  Category,
  ChatMessage,
  ChatThread,
  Listing,
  ListingImage,
  Notification,
  User
} from '../../src/models/index.js';
import { runSeed } from '../../src/scripts/seed.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../../src/services/token.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B11: Listing Lifecycle, 5-Ad Quota Concurrency, Re-Moderation & Renewal', () => {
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

  async function createOrphanImages(sellerId: string, count = 2, opts: { ocrChecked?: boolean; ocrFlagged?: boolean } = {}) {
    const imgs = [];
    for (let i = 0; i < count; i += 1) {
      const r2Key = `listings/${sellerId}/${crypto.randomUUID()}.webp`;
      const doc = await ListingImage.create({
        listingId: null,
        uploadedBy: sellerId,
        r2Key,
        cdnUrl: `${config.CDN_BASE_URL}/${r2Key}`,
        sortOrder: i,
        mimeType: 'image/webp',
        sizeBytes: 50_000,
        exifStripped: true,
        ocrChecked: opts.ocrChecked ?? true,
        ocrFlagged: opts.ocrFlagged ?? false
      });
      imgs.push({
        imageId: doc._id.toString(),
        cdnUrl: doc.cdnUrl,
        r2Key: doc.r2Key,
        sortOrder: i
      });
    }
    return imgs;
  }

  it('enforces strict 5-ad quota under 8 parallel POST /listings requests (5 succeed, 3 get 422)', async () => {
    const seller = await User.create({
      phoneNumber: '+8801711223344',
      activeListingCount: 0,
      sellerProfile: { displayName: 'Concurrent Seller', kycStatus: 'verified', isSellerVerified: true }
    });
    const token = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });
    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    expect(mobiles).not.toBeNull();

    const payloads = await Promise.all(
      Array.from({ length: 8 }, async (_, idx) => {
        const imgs = await createOrphanImages(seller._id.toString(), 2);
        return {
          categoryId: mobiles?._id.toString(),
          title: `Concurrent Test Phone #${idx + 1}`,
          description: 'Mint condition device tested under parallel listing creation.',
          condition: 'used_like_new' as const,
          price: 25000 + idx * 100,
          address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
          attributes: { brand: 'Samsung', unknownInjectedKey: 'shouldBeStripped' },
          images: imgs
        };
      })
    );

    const responses = await Promise.all(
      payloads.map((body) =>
        request(app)
          .post('/api/v1/listings')
          .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
          .set('X-Device-Id', 'dev-concurrent')
          .set('Idempotency-Key', crypto.randomUUID())
          .send(body)
      )
    );

    const successes = responses.filter((r) => r.status === 201);
    const quotaRejected = responses.filter(
      (r) => r.status === 422 && r.body.error.code === 'QUOTA_EXCEEDED'
    );

    expect(successes).toHaveLength(5);
    expect(quotaRejected).toHaveLength(3);

    const dbUser = await User.findById(seller._id).lean();
    expect(dbUser?.activeListingCount).toBe(5);

    // Check unknown attributes stripped on persisted listing
    const oneListing = await Listing.findById(successes[0]?.body.data._id).lean();
    expect((oneListing?.attributes as Record<string, unknown>)?.['unknownInjectedKey']).toBeUndefined();
    expect((oneListing?.attributes as Record<string, unknown>)?.['brand']).toBe('Samsung');
  });

  it('validates free/price rules, category price floors, prohibited Bengali phone numbers, and unverified buyer 403', async () => {
    const buyer = await User.create({ phoneNumber: '+8801722000001' });
    const buyerToken = signAccessToken({
      userId: buyer._id.toString(),
      role: 'USER',
      isSellerVerified: false
    });

    const seller = await User.create({
      phoneNumber: '+8801722000002',
      sellerProfile: { displayName: 'Rules Seller', kycStatus: 'verified', isSellerVerified: true }
    });
    const sellerToken = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });

    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    const giveaway = await Category.findOne({ slug: 'giveaway-free-stuff' }).lean();

    const imgs1 = await createOrphanImages(seller._id.toString(), 2);
    const baseBody = {
      categoryId: mobiles?._id.toString(),
      title: 'Valid Mobile Listing Title',
      description: 'Valid long product description with more than twenty characters.',
      condition: 'used_good' as const,
      price: 12000,
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Dhanmondi' },
      attributes: { brand: 'Apple' },
      images: imgs1
    };

    // Unverified buyer blocked -> 403 FORBIDDEN_KYC_REQUIRED
    const buyerRes = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerToken}`)
      .set('X-Device-Id', 'dev-buyer')
      .set('Idempotency-Key', crypto.randomUUID())
      .send(baseBody);
    expect(buyerRes.status).toBe(403);
    expect(buyerRes.body.error.code).toBe('FORBIDDEN_KYC_REQUIRED');

    // Bengali phone in title -> 400
    const bnPhoneTitle = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`)
      .set('X-Device-Id', 'dev-seller')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ ...baseBody, title: 'Phone call ০১৭১১২২৩৩৪৪' });
    expect(bnPhoneTitle.status).toBe(400);

    // Below category floor (100 < 500 for Mobiles) -> 400 PRICE_BELOW_CATEGORY_FLOOR
    const belowFloor = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`)
      .set('X-Device-Id', 'dev-seller')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ ...baseBody, price: 100 });
    expect(belowFloor.status).toBe(400);
    expect(belowFloor.body.error.code).toBe('PRICE_BELOW_CATEGORY_FLOOR');
    expect(JSON.stringify(belowFloor.body.error.details)).toContain('500');

    // Non-free with price 0 -> 400
    const zeroNonFree = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`)
      .set('X-Device-Id', 'dev-seller')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ ...baseBody, price: 0 });
    expect(zeroNonFree.status).toBe(400);

    // Free item with price 0 succeeds
    const freeRes = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`)
      .set('X-Device-Id', 'dev-seller')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        ...baseBody,
        categoryId: giveaway?._id.toString(),
        condition: 'free',
        price: 0,
        attributes: {}
      });
    expect(freeRes.status).toBe(201);
  });

  it('triggers re-moderation on >30% price edit keeping public fields unchanged, then auto-approves via worker', async () => {
    const seller = await User.create({
      phoneNumber: '+8801733000001',
      sellerProfile: { displayName: 'Edit Seller', kycStatus: 'verified', isSellerVerified: true }
    });
    const token = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });
    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    const imgs = await createOrphanImages(seller._id.toString(), 2, {
      ocrChecked: true,
      ocrFlagged: false
    });

    const createRes = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .set('X-Device-Id', 'dev-edit')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        categoryId: mobiles?._id.toString(),
        title: 'Samsung Galaxy S23 Ultra',
        description: 'Official Bangladesh variant with box and warranty card.',
        condition: 'used_like_new',
        price: 100000,
        address: { division: 'Dhaka', district: 'Dhaka', thana: 'Banani' },
        attributes: { brand: 'Samsung' },
        images: imgs
      });
    const listingId = createRes.body.data._id as string;

    // >30% price drop triggers under_review; old price remains publicly intact
    const editRes = await request(app)
      .patch(`/api/v1/listings/${listingId}`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .send({ price: 50000 });

    expect(editRes.status).toBe(200);
    expect(editRes.body.data.status).toBe('under_review');
    expect(editRes.body.data.triggeredReModeration).toBe(true);
    expect(
      queueProducer.jobs.some((j) => j.queueName === QUEUE_NAMES.LISTING_MODERATION)
    ).toBe(true);

    const midListing = await Listing.findById(listingId).lean();
    expect(midListing?.price).toBe(100000);
    expect(midListing?.pendingRevision?.['price']).toBe(50000);

    // Run moderation worker -> auto-approves cleanly and updates price
    const modResult = await processListingModerationJob(listingId);
    expect(modResult.outcome).toBe('approved');

    const finalListing = await Listing.findById(listingId).lean();
    expect(finalListing?.status).toBe('active');
    expect(finalListing?.price).toBe(50000);
    expect(finalListing?.pendingRevision).toBeNull();
  });

  it('frees quota and locks linked chat threads on DELETE, and enforces quota on expired listing renewal', async () => {
    const seller = await User.create({
      phoneNumber: '+8801744000001',
      sellerProfile: { displayName: 'Delete Seller', kycStatus: 'verified', isSellerVerified: true }
    });
    const buyer = await User.create({ phoneNumber: '+8801744000002' });
    const token = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });
    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    const imgs = await createOrphanImages(seller._id.toString(), 2);

    const createRes = await request(app)
      .post('/api/v1/listings')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .set('X-Device-Id', 'dev-del')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        categoryId: mobiles?._id.toString(),
        title: 'OnePlus 12 256GB Green',
        description: 'Mint condition with SuperVOOC charger and box.',
        condition: 'used_like_new',
        price: 72000,
        address: { division: 'Dhaka', district: 'Dhaka', thana: 'Uttara' },
        attributes: { brand: 'OnePlus' },
        images: imgs
      });
    const listingId = createRes.body.data._id as string;

    const thread = await ChatThread.create({
      listingId,
      buyerId: buyer._id,
      sellerId: seller._id,
      listingSnapshot: {
        title: 'OnePlus 12 256GB Green',
        price: 72000,
        thumbnail: imgs[0]?.cdnUrl ?? '',
        status: 'active'
      },
      currentOffer: {
        amount: 68000,
        proposedBy: buyer._id,
        status: 'pending',
        expiresAt: new Date(Date.now() + 72 * 3600 * 1000)
      }
    });

    const delRes = await request(app)
      .delete(`/api/v1/listings/${listingId}`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`);

    expect(delRes.status).toBe(200);
    expect(delRes.body.data.activeListingCount).toBe(0);
    expect(delRes.body.data.lockedChatThreadsCount).toBe(1);

    const updatedThread = await ChatThread.findById(thread._id).lean();
    expect(updatedThread?.isLocked).toBe(true);
    expect(updatedThread?.lockReason).toBe('LISTING_DELETED_BY_SELLER');
    expect(updatedThread?.currentOffer?.status).toBe('superseded');

    const sysMsgs = await ChatMessage.find({ threadId: thread._id, type: 'SYSTEM' }).lean();
    expect(sysMsgs).toHaveLength(1);
    expect(sysMsgs[0]?.body).toContain('removed by the seller');

    const buyerNotif = await Notification.findOne({
      userId: buyer._id,
      type: 'LISTING_UNAVAILABLE'
    }).lean();
    expect(buyerNotif).not.toBeNull();

    // Test renewal when expired and seller quota is already full (5/5) -> 422 QUOTA_EXCEEDED
    const expiredListing = await Listing.create({
      sellerId: seller._id,
      categoryId: mobiles?._id,
      title: 'Expired Laptop Listing Title',
      description: 'This listing expired thirty days ago and needs renewal.',
      condition: 'used_good',
      price: 45000,
      contactPhone: '+8801744000001',
      location: { type: 'Point', coordinates: [90.3984, 23.8759] },
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Uttara' },
      images: imgs.map((i) => ({
        cdnUrl: i.cdnUrl,
        r2Key: `${i.r2Key}-exp`,
        sortOrder: i.sortOrder,
        ocrFlagged: false
      })),
      coverImageUrl: imgs[0]?.cdnUrl ?? '',
      sellerSnapshot: { displayName: 'Delete Seller', isSellerVerified: true, trustScore: 0 },
      status: 'expired',
      expiresAt: new Date(Date.now() - 86_400_000)
    });

    await User.updateOne({ _id: seller._id }, { $set: { activeListingCount: 5 } });
    const renewFull = await request(app)
      .post(`/api/v1/listings/${expiredListing._id.toString()}/renew`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`);
    expect(renewFull.status).toBe(422);
    expect(renewFull.body.error.code).toBe('QUOTA_EXCEEDED');

    // Free up 1 slot -> renew succeeds!
    await User.updateOne({ _id: seller._id }, { $set: { activeListingCount: 4 } });
    const renewOk = await request(app)
      .post(`/api/v1/listings/${expiredListing._id.toString()}/renew`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`);
    expect(renewOk.status).toBe(200);
    expect(renewOk.body.data.status).toBe('active');
    expect(renewOk.body.data.activeListingCount).toBe(5);
  });
});
