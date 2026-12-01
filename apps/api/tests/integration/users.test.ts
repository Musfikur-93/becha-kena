import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { InMemoryQueueProducer, QUEUE_NAMES, setQueueProducer } from '../../src/jobs/queues.js';
import {
  Category,
  ChatMessage,
  ChatThread,
  IdentityVerification,
  Listing,
  PhoneRevealLog,
  User
} from '../../src/models/index.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../../src/services/token.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B06: Users Domain (Profile, Preferences, Public Profile, Soft Delete)', () => {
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
  });

  afterAll(async () => {
    setQueueProducer(null);
    teardownTestRedis();
    await disconnectTestDb();
  });

  it('returns /users/me shape without leaking sensitive fields and updates profile + queues snapshot sync', async () => {
    const user = await User.create({
      phoneNumber: '+8801711223344',
      trustScore: 4.6,
      completedDealsCount: 9,
      sellerProfile: {
        displayName: 'Tanvir Rahman',
        kycStatus: 'verified',
        isSellerVerified: true
      }
    });

    const token = signAccessToken({
      userId: user._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });

    const meRes = await request(app)
      .get('/api/v1/users/me')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.hasAccountPin).toBe(false);
    expect(meRes.body.data.maxListingQuota).toBe(5);
    expect(meRes.body.data.accountPinHash).toBeUndefined();
    expect(meRes.body.data.deviceIds).toBeUndefined();

    // Reject phone numbers in bio
    const badBio = await request(app)
      .patch('/api/v1/users/me')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .send({ bio: 'Call me 01711223344 anytime!' });
    expect(badBio.status).toBe(400);

    // Reject GPS outside Bangladesh bounds
    const badGps = await request(app)
      .patch('/api/v1/users/me')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .send({ location: { longitude: 0, latitude: 51.5 } });
    expect(badGps.status).toBe(400);

    // Valid update hashes PIN and queues snapshot_sync_queue
    const updateRes = await request(app)
      .patch('/api/v1/users/me')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .send({
        displayName: 'Tanvir Gadgets BD',
        bio: 'Verified seller in Dhaka.',
        manualLocation: { division: 'Dhaka', district: 'Dhaka', thana: 'Banani' },
        location: { longitude: 90.4043, latitude: 23.7937 },
        accountPin: '739204',
        notificationPrefs: { newMessage: false }
      });

    expect(updateRes.status).toBe(200);
    expect(updateRes.body.data.updated).toBe(true);
    expect(updateRes.body.data.snapshotSyncQueued).toBe(true);
    expect(queueProducer.jobs).toHaveLength(1);
    expect(queueProducer.jobs[0]?.queueName).toBe(QUEUE_NAMES.SNAPSHOT_SYNC);

    const dbUser = await User.findById(user._id).select('+accountPinHash').lean();
    expect(dbUser?.accountPinHash).toBeDefined();
    expect(dbUser?.accountPinHash).not.toBe('739204');
    expect(dbUser?.notificationPrefs.newMessage).toBe(false);
    expect(dbUser?.notificationPrefs.offerUpdates).toBe(true);

    const meAfter = await request(app)
      .get('/api/v1/users/me')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`);
    expect(meAfter.body.data.hasAccountPin).toBe(true);
  });

  it('renders public profile with New Seller badge or star rating and hides PII', async () => {
    const newSeller = await User.create({
      phoneNumber: '+8801722000001',
      trustScore: 0,
      completedDealsCount: 0,
      manualLocation: { division: 'Dhaka', district: 'Dhaka', thana: 'Dhanmondi' },
      sellerProfile: {
        displayName: 'Minor Seller',
        kycStatus: 'verified',
        isSellerVerified: true
      }
    });

    await IdentityVerification.create({
      userId: newSeller._id,
      verificationType: 'MINOR_GUARDIAN',
      status: 'verified',
      guardianName: 'Father Name',
      guardianRelationship: 'FATHER',
      canonicalNidHash: 'h1',
      compositeDobHash: 'h2',
      storageKeys: { frontKey: 'f', backKey: 'b', selfieKey: 's' }
    });

    const res = await request(app).get(`/api/v1/users/${newSeller._id.toString()}/public-profile`);
    expect(res.status).toBe(200);
    expect(res.body.data.verificationBadge).toBe('GUARDIAN_VERIFIED');
    expect(res.body.data.badgeLabel).toBe('New Seller');
    expect(res.body.data.thana).toBe('Dhanmondi');
    expect(res.body.data.phoneNumber).toBeUndefined();
    expect(res.body.data.deviceIds).toBeUndefined();
    expect(res.body.data.accountPinHash).toBeUndefined();
  });

  it('atomically soft-deletes user, listings, locks chat threads, and preserves compliance logs', async () => {
    const seller = await User.create({
      phoneNumber: '+8801733000001',
      activeListingCount: 1,
      sellerProfile: { displayName: 'Leaving Seller', kycStatus: 'verified', isSellerVerified: true }
    });
    const buyer = await User.create({ phoneNumber: '+8801733000002' });
    const cat = await Category.create({ name: 'Books', slug: 'books', level: 1, minPriceBDT: 10 });

    const listing = await Listing.create({
      sellerId: seller._id,
      categoryId: cat._id,
      title: 'Clean Code Book Hardcover',
      description: 'Almost new hardcover edition, zero markings inside.',
      condition: 'used_like_new',
      price: 500,
      contactPhone: '+8801733000001',
      location: { type: 'Point', coordinates: [90.4125, 23.8103] },
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
      images: [
        { cdnUrl: 'https://cdn.bechakena.com/1.webp', r2Key: '1.webp', sortOrder: 0 },
        { cdnUrl: 'https://cdn.bechakena.com/2.webp', r2Key: '2.webp', sortOrder: 1 }
      ],
      coverImageUrl: 'https://cdn.bechakena.com/1.webp',
      sellerSnapshot: { displayName: 'Leaving Seller', isSellerVerified: true, trustScore: 0 },
      expiresAt: new Date(Date.now() + 30 * 86400 * 1000)
    });

    const thread = await ChatThread.create({
      listingId: listing._id,
      buyerId: buyer._id,
      sellerId: seller._id,
      listingSnapshot: {
        title: listing.title,
        price: 500,
        thumbnail: listing.coverImageUrl,
        status: 'active'
      }
    });

    await IdentityVerification.create({
      userId: seller._id,
      verificationType: 'ADULT_SELF',
      status: 'verified',
      canonicalNidHash: 'keep-for-audit',
      compositeDobHash: 'keep-dob',
      storageKeys: { frontKey: 'f', backKey: 'b', selfieKey: 's' }
    });
    await PhoneRevealLog.create({
      listingId: listing._id,
      sellerId: seller._id,
      buyerId: buyer._id,
      phoneRevealed: '+8801733000001',
      ipAddress: 'hashed-ip'
    });

    const token = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });

    const delRes = await request(app)
      .delete('/api/v1/users/me')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .send({ reason: 'Closing account', confirmDelete: true });

    expect(delRes.status).toBe(200);
    expect(delRes.body.data.status).toBe('deleted');

    const dbSeller = await User.findById(seller._id).lean();
    expect(dbSeller?.status).toBe('deleted');
    expect(dbSeller?.activeListingCount).toBe(0);

    const dbListing = await Listing.findById(listing._id).lean();
    expect(dbListing?.status).toBe('deleted');

    const dbThread = await ChatThread.findById(thread._id).lean();
    expect(dbThread?.isLocked).toBe(true);
    expect(dbThread?.lockReason).toBe('USER_ACCOUNT_CLOSED');

    const sysMsgs = await ChatMessage.find({ threadId: thread._id, type: 'SYSTEM' }).lean();
    expect(sysMsgs).toHaveLength(1);

    // Compliance records preserved
    expect(await IdentityVerification.countDocuments({ userId: seller._id })).toBe(1);
    expect(await PhoneRevealLog.countDocuments({ sellerId: seller._id })).toBe(1);

    // Subsequent requests with old JWT rejected immediately
    const postDelCheck = await request(app)
      .get('/api/v1/users/me')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`);
    expect(postDelCheck.status).toBe(403);
  });

  it('rolls back entire deletion cascade if a mid-transaction failure occurs', async () => {
    const seller = await User.create({
      phoneNumber: '+8801733999999',
      activeListingCount: 1
    });

    const spy = vi.spyOn(Listing, 'updateMany').mockRejectedValueOnce(new Error('Simulated DB fault'));

    const token = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: false
    });

    const res = await request(app)
      .delete('/api/v1/users/me')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .send({ confirmDelete: true });

    expect(res.status).toBe(500);
    spy.mockRestore();

    // User status MUST have rolled back to 'active'
    const dbSeller = await User.findById(seller._id).lean();
    expect(dbSeller?.status).toBe('active');
    expect(dbSeller?.activeListingCount).toBe(1);
  });
});
