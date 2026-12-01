import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { getRedis } from '../../src/config/redis.js';
import { InMemoryQueueProducer, QUEUE_NAMES, setQueueProducer } from '../../src/jobs/queues.js';
import {
  Category,
  ChatMessage,
  ChatThread,
  Listing,
  Notification,
  PhoneRevealLog,
  User
} from '../../src/models/index.js';
import { runSeed } from '../../src/scripts/seed.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../../src/services/token.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B13: Seller Dashboard, Eligible Buyers, Mark Sold & Confirm Purchase', () => {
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

  it('returns seller dashboard KPIs including Redis views buffer, unions eligible buyers cleanly, and executes mark-sold + confirm-purchase', async () => {
    const seller = await User.create({
      phoneNumber: '+8801711223344',
      activeListingCount: 1,
      trustScore: 4.5,
      completedDealsCount: 2,
      sellerProfile: { displayName: 'Verified Seller', kycStatus: 'verified', isSellerVerified: true }
    });
    const chatBuyer = await User.create({
      phoneNumber: '+8801811223344',
      sellerProfile: { displayName: 'Chat Offer Buyer', kycStatus: 'pending', isSellerVerified: false }
    });
    const revealBuyer = await User.create({
      phoneNumber: '+8801911223344',
      sellerProfile: { displayName: 'Phone Reveal Buyer', kycStatus: 'pending', isSellerVerified: false }
    });
    const strangerBuyer = await User.create({
      phoneNumber: '+8801611223344',
      sellerProfile: { displayName: 'Unrelated User', kycStatus: 'pending', isSellerVerified: false }
    });
    const bannedBuyer = await User.create({
      phoneNumber: '+8801511223344',
      status: 'banned',
      sellerProfile: { displayName: 'Banned User', kycStatus: 'pending', isSellerVerified: false }
    });

    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    const listing = await Listing.create({
      sellerId: seller._id,
      categoryId: mobiles?._id,
      title: 'Sony WH-1000XM5 Headphones',
      description: 'Mint condition noise-canceling headphones with hard case.',
      condition: 'used_like_new',
      price: 32000,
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
      sellerSnapshot: { displayName: 'Verified Seller', isSellerVerified: true, trustScore: 4.5 },
      status: 'active',
      viewsCount: 10,
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
    });

    // Add buffered views in Redis
    await getRedis().set(`views:${listing._id.toString()}`, '5');

    // chatBuyer has both a chat thread (with accepted offer) AND a phone reveal log (must NOT duplicate!)
    const thread1 = await ChatThread.create({
      listingId: listing._id,
      buyerId: chatBuyer._id,
      sellerId: seller._id,
      listingSnapshot: {
        title: listing.title,
        price: listing.price,
        thumbnail: listing.coverImageUrl,
        status: 'active'
      },
      currentOffer: {
        amount: 30000,
        agreedPrice: 30000,
        proposedBy: chatBuyer._id,
        status: 'accepted',
        expiresAt: new Date(Date.now() + 72 * 3600 * 1000)
      }
    });

    const threadBanned = await ChatThread.create({
      listingId: listing._id,
      buyerId: bannedBuyer._id,
      sellerId: seller._id,
      listingSnapshot: {
        title: listing.title,
        price: listing.price,
        thumbnail: listing.coverImageUrl,
        status: 'active'
      }
    });

    await PhoneRevealLog.create([
      {
        listingId: listing._id,
        sellerId: seller._id,
        buyerId: chatBuyer._id,
        phoneRevealed: seller.phoneNumber,
        ipAddress: 'hashed-1',
        deviceId: 'dev-1',
        revealedAt: new Date(Date.now() - 60_000)
      },
      {
        listingId: listing._id,
        sellerId: seller._id,
        buyerId: revealBuyer._id,
        phoneRevealed: seller.phoneNumber,
        ipAddress: 'hashed-2',
        deviceId: 'dev-2',
        revealedAt: new Date(Date.now() - 120_000)
      }
    ]);

    const sellerToken = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });
    const chatBuyerToken = signAccessToken({
      userId: chatBuyer._id.toString(),
      role: 'USER',
      isSellerVerified: false
    });
    const strangerToken = signAccessToken({
      userId: strangerBuyer._id.toString(),
      role: 'USER',
      isSellerVerified: false
    });

    // 1. Seller dashboard KPIs
    const dash = await request(app)
      .get('/api/v1/seller/dashboard?tab=active')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`);
    expect(dash.status).toBe(200);
    expect(dash.body.data.quota).toEqual({
      activeListingCount: 1,
      maxAllowed: 5,
      remainingSlots: 4
    });
    expect(dash.body.data.kpis).toEqual({
      totalViews30d: 15,
      totalPhoneReveals30d: 2,
      activeChatThreads: 2,
      completedDealsCount: 2,
      trustScore: 4.5
    });
    expect(dash.body.data.listings).toHaveLength(1);
    expect(dash.body.data.listings[0].viewsCount).toBe(15);

    // 2. Eligible buyers union (no duplicates, banned excluded)
    const eligible = await request(app)
      .get(`/api/v1/listings/${listing._id.toString()}/eligible-buyers`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`);
    expect(eligible.status).toBe(200);
    expect(eligible.body.data.candidates).toHaveLength(2);
    expect(eligible.body.data.candidates[0].buyerId).toBe(chatBuyer._id.toString());
    expect(eligible.body.data.candidates[0].interactionType).toBe('CHAT_AND_OFFER');
    expect(eligible.body.data.candidates[0].acceptedOfferAmount).toBe(30000);
    expect(eligible.body.data.candidates[1].buyerId).toBe(revealBuyer._id.toString());
    expect(eligible.body.data.candidates[1].interactionType).toBe('PHONE_REVEAL');

    // 3. Mark sold with non-eligible stranger -> 400 VALIDATION_ERROR
    const invalidMarkSold = await request(app)
      .post(`/api/v1/listings/${listing._id.toString()}/mark-sold`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`)
      .send({ buyerId: strangerBuyer._id.toString(), finalPriceBDT: 30000 });
    expect(invalidMarkSold.status).toBe(400);
    expect(invalidMarkSold.body.error.code).toBe('VALIDATION_ERROR');

    // 4. Valid mark sold to chatBuyer -> decrements activeListingCount once, locks threads + SYSTEM msg
    const markSold = await request(app)
      .post(`/api/v1/listings/${listing._id.toString()}/mark-sold`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`)
      .send({ buyerId: chatBuyer._id.toString(), finalPriceBDT: 30000 });
    expect(markSold.status).toBe(200);
    expect(markSold.body.data.status).toBe('sold');
    expect(markSold.body.data.activeListingCount).toBe(0);
    expect(markSold.body.data.buyerConfirmationSent).toBe(true);

    const updatedSellerAfterSold = await User.findById(seller._id).lean();
    expect(updatedSellerAfterSold?.activeListingCount).toBe(0);

    const lockedThread1 = await ChatThread.findById(thread1._id).lean();
    const lockedThreadBanned = await ChatThread.findById(threadBanned._id).lean();
    expect(lockedThread1?.isLocked).toBe(true);
    expect(lockedThread1?.lockReason).toBe('ITEM_SOLD');
    expect(lockedThreadBanned?.isLocked).toBe(true);

    const sysMessages = await ChatMessage.find({ threadId: thread1._id, type: 'SYSTEM' }).lean();
    expect(sysMessages.length).toBeGreaterThanOrEqual(1);

    const confirmNotif = await Notification.findOne({
      userId: chatBuyer._id,
      type: 'CONFIRM_PURCHASE'
    }).lean();
    expect(confirmNotif).not.toBeNull();

    // 5. Confirm purchase by wrong buyer -> 403 FORBIDDEN
    const wrongConfirm = await request(app)
      .post(`/api/v1/listings/${listing._id.toString()}/confirm-purchase`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${strangerToken}`)
      .send({ confirmed: true });
    expect(wrongConfirm.status).toBe(403);

    // 6. Confirm purchase by selected buyer -> 200, increments completedDealsCount & enqueues trust job
    const okConfirm = await request(app)
      .post(`/api/v1/listings/${listing._id.toString()}/confirm-purchase`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${chatBuyerToken}`)
      .send({ confirmed: true });
    expect(okConfirm.status).toBe(200);
    expect(okConfirm.body.data.dealConfirmedByBuyer).toBe(true);
    expect(okConfirm.body.data.canSubmitReview).toBe(true);
    expect(okConfirm.body.data.reviewWindowExpiresAt).toBeTruthy();

    const updatedSellerAfterConfirm = await User.findById(seller._id).lean();
    expect(updatedSellerAfterConfirm?.completedDealsCount).toBe(3);
    expect(
      queueProducer.jobs.some((j) => j.queueName === QUEUE_NAMES.TRUST_SCORE_RECALC)
    ).toBe(true);

    // 7. Double confirm -> 409 DUPLICATE_SUBMISSION
    const dupConfirm = await request(app)
      .post(`/api/v1/listings/${listing._id.toString()}/confirm-purchase`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${chatBuyerToken}`)
      .send({ confirmed: true });
    expect(dupConfirm.status).toBe(409);
    expect(dupConfirm.body.error.code).toBe('DUPLICATE_SUBMISSION');
  });
});
