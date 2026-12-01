import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getMockSmsAdapter } from '../../src/adapters/sms/index.js';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import {
  BanAppeal,
  Category,
  ChatMessage,
  ChatThread,
  Listing,
  Notification,
  Report,
  User
} from '../../src/models/index.js';
import { runSeed } from '../../src/scripts/seed.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../../src/services/token.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B17: Trust & Safety Reports, Auto-Escalation & Ban Appeals', () => {
  const app = createApp();

  beforeAll(async () => {
    await connectTestDb();
    setupTestRedis();
  });

  beforeEach(async () => {
    await clearTestDb();
    await clearTestRedis();
    getMockSmsAdapter().clear();
    await runSeed();
  });

  afterAll(async () => {
    teardownTestRedis();
    await disconnectTestDb();
  });

  it('captures immutable evidenceSnapshots per target type, enforces deduplication/participant rules, and auto-escalates after 3 distinct reports', async () => {
    const seller = await User.create({
      phoneNumber: '+8801711223344',
      sellerProfile: { displayName: 'Flagged Seller', kycStatus: 'verified', isSellerVerified: true }
    });
    const r1 = await User.create({
      phoneNumber: '+8801811223341',
      sellerProfile: { displayName: 'Reporter 1', kycStatus: 'pending', isSellerVerified: false }
    });
    const r2 = await User.create({
      phoneNumber: '+8801811223342',
      sellerProfile: { displayName: 'Reporter 2', kycStatus: 'pending', isSellerVerified: false }
    });
    const r3 = await User.create({
      phoneNumber: '+8801811223343',
      sellerProfile: { displayName: 'Reporter 3', kycStatus: 'pending', isSellerVerified: false }
    });
    const moderator = await User.create({
      phoneNumber: '+8801911223349',
      role: 'MODERATOR',
      sellerProfile: { displayName: 'Lead Mod', kycStatus: 'verified', isSellerVerified: true }
    });

    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    const listing = await Listing.create({
      sellerId: seller._id,
      categoryId: mobiles?._id,
      title: 'Suspicious Brand New Phone Deal',
      description: 'Seller asking for advance courier transfer on suspiciously cheap phone.',
      condition: 'new',
      price: 20000,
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
      sellerSnapshot: { displayName: 'Flagged Seller', isSellerVerified: true, trustScore: 3.5 },
      status: 'active',
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
    });

    const thread = await ChatThread.create({
      listingId: listing._id,
      buyerId: r1._id,
      sellerId: seller._id,
      listingSnapshot: {
        title: listing.title,
        price: listing.price,
        thumbnail: listing.coverImageUrl,
        status: 'active'
      }
    });
    const badMsg = await ChatMessage.create({
      threadId: thread._id,
      clientMessageId: 'scam-msg-1',
      senderId: seller._id,
      type: 'TEXT',
      body: 'Send 500 BDT advance courier charge first',
      moderationFlag: 'SCAM_WARNING'
    });

    const tok1 = signAccessToken({ userId: r1._id.toString(), role: 'USER', isSellerVerified: false });
    const tok2 = signAccessToken({ userId: r2._id.toString(), role: 'USER', isSellerVerified: false });
    const tok3 = signAccessToken({ userId: r3._id.toString(), role: 'USER', isSellerVerified: false });
    const sellerTok = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });

    // Self-report -> 403
    const selfRes = await request(app)
      .post('/api/v1/reports')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerTok}`)
      .send({
        targetType: 'LISTING',
        targetId: listing._id.toString(),
        reason: 'OTHER',
        description: 'Attempting to report my own listing.'
      });
    expect(selfRes.status).toBe(403);

    // Message report by non-participant (r2) -> 403 FORBIDDEN
    const nonPartMsgRep = await request(app)
      .post('/api/v1/reports')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${tok2}`)
      .send({
        targetType: 'MESSAGE',
        targetId: badMsg._id.toString(),
        reason: 'SCAM_ADVANCE_PAYMENT',
        description: 'Outsider trying to report private chat message.'
      });
    expect(nonPartMsgRep.status).toBe(403);

    // Message report by participant (r1) -> 201 with thread snapshot
    const msgRep = await request(app)
      .post('/api/v1/reports')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${tok1}`)
      .send({
        targetType: 'MESSAGE',
        targetId: badMsg._id.toString(),
        reason: 'SCAM_ADVANCE_PAYMENT',
        description: 'Seller requested 500 BDT advance via bKash.'
      });
    expect(msgRep.status).toBe(201);
    const savedMsgReport = await Report.findById(msgRep.body.data.reportId).lean();
    expect(savedMsgReport?.evidenceSnapshot?.['threadId']).toBe(thread._id.toString());
    expect(Array.isArray(savedMsgReport?.evidenceSnapshot?.['messages'])).toBe(true);

    // User report snapshot
    const userRep = await request(app)
      .post('/api/v1/reports')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${tok1}`)
      .send({
        targetType: 'USER',
        targetId: seller._id.toString(),
        reason: 'SCAM_ADVANCE_PAYMENT',
        description: 'Account repeatedly asking for advance fees.'
      });
    expect(userRep.status).toBe(201);
    const savedUserReport = await Report.findById(userRep.body.data.reportId).lean();
    expect(savedUserReport?.evidenceSnapshot?.['activeListingIds']).toContain(listing._id.toString());

    // Duplicate report -> 409 DUPLICATE_SUBMISSION
    const dupRep = await request(app)
      .post('/api/v1/reports')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${tok1}`)
      .send({
        targetType: 'USER',
        targetId: seller._id.toString(),
        reason: 'OTHER',
        description: 'Duplicate user report must be blocked.'
      });
    expect(dupRep.status).toBe(409);
    expect(dupRep.body.error.code).toBe('DUPLICATE_SUBMISSION');

    // 3 distinct listing reports within 24h auto-escalate listing to under_review + notify mods
    for (const tok of [tok1, tok2, tok3]) {
      const repRes = await request(app)
        .post('/api/v1/reports')
        .set('Cookie', `${ACCESS_COOKIE_NAME}=${tok}`)
        .send({
          targetType: 'LISTING',
          targetId: listing._id.toString(),
          reason: 'FAKE_PRODUCT',
          description: 'Listing appears counterfeit and requests advance fee.'
        });
      expect(repRes.status).toBe(201);
    }

    const updatedListing = await Listing.findById(listing._id).lean();
    expect(updatedListing?.status).toBe('under_review');
    expect(updatedListing?.moderationEscalatedAt).toBeTruthy();

    const modNotif = await Notification.findOne({
      userId: moderator._id,
      type: 'LISTING_REVIEW_ESCALATED'
    }).lean();
    expect(modNotif).not.toBeNull();
  });

  it('requires OTP proof for ban appeals, rejects wrong OTP/active user/duplicate open appeal, and supports evidence upload-urls', async () => {
    const bannedPhone = '+8801711223355';
    const activePhone = '+8801811223366';

    const bannedUser = await User.create({
      phoneNumber: bannedPhone,
      status: 'banned',
      banReason: 'Suspected compromised device',
      sellerProfile: { displayName: 'Appealing User', kycStatus: 'verified', isSellerVerified: true }
    });
    await User.create({
      phoneNumber: activePhone,
      status: 'active',
      sellerProfile: { displayName: 'Active User', kycStatus: 'pending', isSellerVerified: false }
    });

    // Request OTP with intent APPEAL for both numbers
    await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'mock-ok')
      .set('X-Device-Id', 'appeal-device-1')
      .send({ phoneNumber: bannedPhone, intent: 'APPEAL' });

    await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'mock-ok')
      .set('X-Device-Id', 'appeal-device-2')
      .send({ phoneNumber: activePhone, intent: 'APPEAL' });

    const bannedOtp = getMockSmsAdapter().getLastOtp(bannedPhone) ?? '000000';
    const activeOtp = getMockSmsAdapter().getLastOtp(activePhone) ?? '000000';

    // Wrong OTP -> 400 OTP_INVALID_OR_EXPIRED
    const wrongOtpRes = await request(app)
      .post('/api/v1/appeals')
      .set('X-Turnstile-Token', 'mock-ok')
      .send({
        phoneNumber: bannedPhone,
        otpCode: '000000',
        appealReason: 'My account was wrongly flagged after my phone got stolen.',
        contactEmailOrPhone: bannedPhone
      });
    expect(wrongOtpRes.status).toBe(400);
    expect(wrongOtpRes.body.error.code).toBe('OTP_INVALID_OR_EXPIRED');

    // Active user -> 403 FORBIDDEN
    const activeRes = await request(app)
      .post('/api/v1/appeals')
      .set('X-Turnstile-Token', 'mock-ok')
      .send({
        phoneNumber: activePhone,
        otpCode: activeOtp,
        appealReason: 'Active user attempting to submit an unnecessary appeal.',
        contactEmailOrPhone: activePhone
      });
    expect(activeRes.status).toBe(403);

    // Step 1: get presigned upload URLs with OTP proof
    const uploadUrlsRes = await request(app)
      .post('/api/v1/appeals/upload-urls')
      .set('X-Turnstile-Token', 'mock-ok')
      .send({
        phoneNumber: bannedPhone,
        otpCode: bannedOtp,
        mimeTypes: ['image/webp']
      });
    expect(uploadUrlsRes.status).toBe(200);
    expect(uploadUrlsRes.body.data.uploads).toHaveLength(1);
    const evidenceKey = uploadUrlsRes.body.data.uploads[0].storageKey as string;
    expect(evidenceKey.startsWith(`appeals/${bannedUser._id.toString()}/`)).toBe(true);

    // Step 2: submit appeal reusing the OTP proof within 10m -> 201 Created
    const appealRes = await request(app)
      .post('/api/v1/appeals')
      .set('X-Turnstile-Token', 'mock-ok')
      .send({
        phoneNumber: bannedPhone,
        otpCode: bannedOtp,
        appealReason: 'My SIM was stolen last week; I have recovered my number with GD copy.',
        contactEmailOrPhone: bannedPhone,
        evidenceKeys: [evidenceKey]
      });
    expect(appealRes.status).toBe(201);
    expect(appealRes.body.data.status).toBe('pending');
    expect(await BanAppeal.countDocuments({ userId: bannedUser._id })).toBe(1);

    // Request fresh OTP and submit second open appeal -> 409 DUPLICATE_SUBMISSION
    await clearTestRedis();
    await request(app)
      .post('/api/v1/auth/otp/request')
      .set('X-Turnstile-Token', 'mock-ok')
      .set('X-Device-Id', 'appeal-device-1')
      .send({ phoneNumber: bannedPhone, intent: 'APPEAL' });
    const freshOtp = getMockSmsAdapter().getLastOtp(bannedPhone) ?? '000000';

    const dupAppeal = await request(app)
      .post('/api/v1/appeals')
      .set('X-Turnstile-Token', 'mock-ok')
      .send({
        phoneNumber: bannedPhone,
        otpCode: freshOtp,
        appealReason: 'Second simultaneous appeal while first one is still pending.',
        contactEmailOrPhone: bannedPhone
      });
    expect(dupAppeal.status).toBe(409);
    expect(dupAppeal.body.error.code).toBe('DUPLICATE_SUBMISSION');
  });
});
