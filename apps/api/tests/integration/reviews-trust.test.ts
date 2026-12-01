import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { InMemoryQueueProducer, QUEUE_NAMES, setQueueProducer } from '../../src/jobs/queues.js';
import { processTrustScoreRecalcJob } from '../../src/jobs/workers/trustScore.worker.js';
import {
  Category,
  ChatMessage,
  ChatThread,
  Listing,
  Review,
  User
} from '../../src/models/index.js';
import { runSeed } from '../../src/scripts/seed.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../../src/services/token.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B16: Verified Reviews, Edit Window Lock & Trust Score Worker', () => {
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

  it('enforces deal unlock rules, duplicate/48h-window locks, abbreviated reviewer names, and trustScore + snapshot sync worker', async () => {
    const seller = await User.create({
      phoneNumber: '+8801711223344',
      completedDealsCount: 1,
      sellerProfile: { displayName: 'Trusted Tech Shop', kycStatus: 'verified', isSellerVerified: true }
    });
    const buyer1 = await User.create({
      phoneNumber: '+8801811223344',
      sellerProfile: { displayName: 'Mahmudul Hasan', kycStatus: 'pending', isSellerVerified: false }
    });
    const buyer2 = await User.create({
      phoneNumber: '+8801911223344',
      sellerProfile: { displayName: 'Tanvir Ahmed', kycStatus: 'pending', isSellerVerified: false }
    });

    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    const baseImg = [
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
    ];

    const unconfirmedSold = await Listing.create({
      sellerId: seller._id,
      categoryId: mobiles?._id,
      title: 'Unconfirmed Sold Phone',
      description: 'Sold phone without buyer confirmation, accepted offer, or 3 two-way msgs.',
      condition: 'used_good',
      price: 15000,
      contactPhone: '+8801711223344',
      location: { type: 'Point', coordinates: [90.4125, 23.7925] },
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
      images: baseImg,
      coverImageUrl: `${config.CDN_BASE_URL}/listings/seed/a.webp`,
      sellerSnapshot: { displayName: 'Trusted Tech Shop', isSellerVerified: true, trustScore: 0 },
      status: 'sold',
      soldToBuyerId: buyer1._id,
      soldAt: new Date(),
      dealConfirmedByBuyer: false,
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
    });

    const confirmedSold = await Listing.create({
      sellerId: seller._id,
      categoryId: mobiles?._id,
      title: 'Confirmed Sold Phone',
      description: 'Sold phone with buyer confirmation for review flow test.',
      condition: 'used_like_new',
      price: 55000,
      contactPhone: '+8801711223344',
      location: { type: 'Point', coordinates: [90.4125, 23.7925] },
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
      images: baseImg,
      coverImageUrl: `${config.CDN_BASE_URL}/listings/seed/a.webp`,
      sellerSnapshot: { displayName: 'Trusted Tech Shop', isSellerVerified: true, trustScore: 0 },
      status: 'sold',
      soldToBuyerId: buyer1._id,
      soldAt: new Date(),
      dealConfirmedByBuyer: true,
      dealConfirmedAt: new Date(),
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
    });

    const chatUnlockedSold = await Listing.create({
      sellerId: seller._id,
      categoryId: mobiles?._id,
      title: 'Two-Way Chat Unlocked Phone',
      description: 'Sold phone unlocked via >=3 two-way messages in chat thread.',
      condition: 'used_good',
      price: 25000,
      contactPhone: '+8801711223344',
      location: { type: 'Point', coordinates: [90.4125, 23.7925] },
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
      images: baseImg,
      coverImageUrl: `${config.CDN_BASE_URL}/listings/seed/a.webp`,
      sellerSnapshot: { displayName: 'Trusted Tech Shop', isSellerVerified: true, trustScore: 0 },
      status: 'sold',
      soldToBuyerId: buyer2._id,
      soldAt: new Date(),
      dealConfirmedByBuyer: false,
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
    });

    const thread = await ChatThread.create({
      listingId: chatUnlockedSold._id,
      buyerId: buyer2._id,
      sellerId: seller._id,
      listingSnapshot: {
        title: chatUnlockedSold.title,
        price: chatUnlockedSold.price,
        thumbnail: chatUnlockedSold.coverImageUrl,
        status: 'sold'
      }
    });
    await ChatMessage.insertMany([
      ...[1, 2, 3].map((i) => ({
        threadId: thread._id,
        clientMessageId: `b-${i}`,
        senderId: buyer2._id,
        type: 'TEXT',
        body: `Buyer message ${i}`
      })),
      ...[1, 2, 3].map((i) => ({
        threadId: thread._id,
        clientMessageId: `s-${i}`,
        senderId: seller._id,
        type: 'TEXT',
        body: `Seller message ${i}`
      }))
    ]);

    const buyer1Token = signAccessToken({
      userId: buyer1._id.toString(),
      role: 'USER',
      isSellerVerified: false
    });
    const buyer2Token = signAccessToken({
      userId: buyer2._id.toString(),
      role: 'USER',
      isSellerVerified: false
    });

    // Review without confirmation/accepted offer/3-way chat -> 403
    const denied = await request(app)
      .post(`/api/v1/listings/${unconfirmedSold._id.toString()}/reviews`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyer1Token}`)
      .send({ rating: 5, comment: 'Trying to review before deal unlocked.' });
    expect(denied.status).toBe(403);

    // Review with confirmation -> 201 + enqueues trust recalc
    const rev1 = await request(app)
      .post(`/api/v1/listings/${confirmedSold._id.toString()}/reviews`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyer1Token}`)
      .send({
        rating: 5,
        comment: 'Phone matched description 100%, very smooth meeting in Gulshan.'
      });
    expect(rev1.status).toBe(201);
    const reviewId = rev1.body.data._id as string;
    expect(
      queueProducer.jobs.some((j) => j.queueName === QUEUE_NAMES.TRUST_SCORE_RECALC)
    ).toBe(true);

    // Duplicate review -> 409 DUPLICATE_SUBMISSION
    const dup = await request(app)
      .post(`/api/v1/listings/${confirmedSold._id.toString()}/reviews`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyer1Token}`)
      .send({
        rating: 4,
        comment: 'Duplicate attempt should return conflict.'
      });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('DUPLICATE_SUBMISSION');

    // Review unlocked by >=3 two-way messages -> 201
    const rev2 = await request(app)
      .post(`/api/v1/listings/${chatUnlockedSold._id.toString()}/reviews`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyer2Token}`)
      .send({
        rating: 5,
        comment: 'Great seller, met promptly and device works great!'
      });
    expect(rev2.status).toBe(201);

    // Edit within 48h -> 200; expire editableUntil -> 403 REVIEW_WINDOW_LOCKED
    const edited = await request(app)
      .patch(`/api/v1/reviews/${reviewId}`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyer1Token}`)
      .send({ rating: 5, comment: 'Updated: battery health was even better than expected.' });
    expect(edited.status).toBe(200);

    await Review.updateOne(
      { _id: reviewId },
      { $set: { editableUntil: new Date(Date.now() - 1000) } }
    );
    const lockedEdit = await request(app)
      .patch(`/api/v1/reviews/${reviewId}`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyer1Token}`)
      .send({ rating: 3 });
    expect(lockedEdit.status).toBe(403);
    expect(lockedEdit.body.error.code).toBe('REVIEW_WINDOW_LOCKED');

    // Public reviews feed shows abbreviated names ("Mahmudul H.")
    const pubReviews = await request(app).get(
      `/api/v1/users/${seller._id.toString()}/reviews?limit=1`
    );
    expect(pubReviews.status).toBe(200);
    expect(pubReviews.body.data).toHaveLength(1);
    expect(pubReviews.body.meta.hasMore).toBe(true);
    const allNames = [pubReviews.body.data[0].reviewerDisplayName];

    const pubPage2 = await request(app).get(
      `/api/v1/users/${seller._id.toString()}/reviews?limit=1&cursor=${encodeURIComponent(pubReviews.body.meta.nextCursor)}`
    );
    expect(pubPage2.status).toBe(200);
    allNames.push(pubPage2.body.data[0].reviewerDisplayName);
    expect(allNames.sort()).toEqual(['Mahmudul H.', 'Tanvir A.']);

    // Run Trust Score Worker -> 5.0 * (1 / 10) = 0.5 and enqueues SNAPSHOT_SYNC
    queueProducer.clear();
    const computedScore = await processTrustScoreRecalcJob(seller._id.toString());
    expect(computedScore).toBe(0.5);
    const refreshedSeller = await User.findById(seller._id).lean();
    expect(refreshedSeller?.trustScore).toBe(0.5);
    expect(
      queueProducer.jobs.some(
        (j) =>
          j.queueName === QUEUE_NAMES.SNAPSHOT_SYNC &&
          j.data['sellerId'] === seller._id.toString()
      )
    ).toBe(true);
  });
});
