import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getMockOcrAdapter } from '../../src/adapters/ocr/index.js';
import { getStorage } from '../../src/adapters/storage/index.js';
import { config } from '../../src/config/env.js';
import { getRedis } from '../../src/config/redis.js';
import { handleFinalWorkerFailure } from '../../src/jobs/dlq.js';
import { InMemoryQueueProducer, QUEUE_NAMES, setQueueProducer } from '../../src/jobs/queues.js';
import { processImageOcrScanJob } from '../../src/jobs/workers/imageOcr.worker.js';
import {
  processListingExpiryCron,
  processListingExpiryWarningCron
} from '../../src/jobs/workers/listingExpiry.worker.js';
import {
  processEvidencePurgeCron,
  processOrphanImageCleanupCron
} from '../../src/jobs/workers/maintenance.worker.js';
import { processOfferExpiryJob } from '../../src/jobs/workers/offerExpiry.worker.js';
import { processSnapshotSyncJob } from '../../src/jobs/workers/snapshotSync.worker.js';
import { processViewsFlushCron } from '../../src/jobs/workers/viewsFlush.worker.js';
import {
  AdminAuditLog,
  Category,
  ChatMessage,
  ChatThread,
  Listing,
  ListingImage,
  Report,
  User
} from '../../src/models/index.js';
import { runSeed } from '../../src/scripts/seed.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B20: BullMQ Workers, Idempotent Crons, OCR Moderation & DLQ Escalation', () => {
  const queueProducer = new InMemoryQueueProducer();

  beforeAll(async () => {
    await connectTestDb();
    setupTestRedis();
    setQueueProducer(queueProducer);
  });

  beforeEach(async () => {
    await clearTestDb();
    await clearTestRedis();
    queueProducer.clear();
    getMockOcrAdapter().clear();
    await runSeed();
  });

  afterAll(async () => {
    setQueueProducer(null);
    teardownTestRedis();
    await disconnectTestDb();
  });

  it('flushes buffered Redis views under concurrent INCR, warns Day-27 listings once, and expires past-due listings idempotently (decrementing quota strictly once)', async () => {
    const seller = await User.create({
      phoneNumber: '+8801711223344',
      activeListingCount: 2,
      sellerProfile: { displayName: 'Cron Seller', kycStatus: 'verified', isSellerVerified: true }
    });
    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    const imgs = [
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

    const expiringSoon = await Listing.create({
      sellerId: seller._id,
      categoryId: mobiles?._id,
      title: 'Day 28 Expiring Soon Phone',
      description: 'Active listing within 72h expiry warning window.',
      condition: 'used_good',
      price: 22000,
      contactPhone: '+8801711223344',
      location: { type: 'Point', coordinates: [90.4125, 23.7925] },
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
      images: imgs,
      coverImageUrl: imgs[0].cdnUrl,
      sellerSnapshot: { displayName: 'Cron Seller', isSellerVerified: true, trustScore: 4.1 },
      status: 'active',
      viewsCount: 10,
      expiresAt: new Date(Date.now() + 48 * 3600 * 1000)
    });

    const pastDue = await Listing.create({
      sellerId: seller._id,
      categoryId: mobiles?._id,
      title: 'Day 31 Expired Phone',
      description: 'Active listing whose 30-day window has elapsed.',
      condition: 'used_good',
      price: 19000,
      contactPhone: '+8801711223344',
      location: { type: 'Point', coordinates: [90.4125, 23.7925] },
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
      images: imgs,
      coverImageUrl: imgs[0].cdnUrl,
      sellerSnapshot: { displayName: 'Cron Seller', isSellerVerified: true, trustScore: 4.1 },
      status: 'active',
      viewsCount: 5,
      expiresAt: new Date(Date.now() - 3600 * 1000)
    });

    // 1. Concurrent INCR on Redis views buffer + flush
    const redis = getRedis();
    await Promise.all(
      Array.from({ length: 12 }, () => redis.incr(`views:${expiringSoon._id.toString()}`))
    );
    const flushRes = await processViewsFlushCron();
    expect(flushRes.flushedListings).toBe(1);
    expect(flushRes.totalViewsAdded).toBe(12);
    expect(await redis.get(`views:${expiringSoon._id.toString()}`)).toBeNull();
    const afterFlush = await Listing.findById(expiringSoon._id).lean();
    expect(afterFlush?.viewsCount).toBe(22);

    // 2. Day-27 warning cron runs twice -> warns strictly once
    const warn1 = await processListingExpiryWarningCron();
    const warn2 = await processListingExpiryWarningCron();
    expect(warn1.warnedCount).toBe(1);
    expect(warn2.warnedCount).toBe(0);

    // 3. Expiry cron runs twice -> expires pastDue and decrements seller quota strictly once (2 -> 1)
    const exp1 = await processListingExpiryCron();
    const exp2 = await processListingExpiryCron();
    expect(exp1.expiredCount).toBe(1);
    expect(exp2.expiredCount).toBe(0);

    const updatedSeller = await User.findById(seller._id).lean();
    expect(updatedSeller?.activeListingCount).toBe(1);
    const expiredDoc = await Listing.findById(pastDue._id).lean();
    expect(expiredDoc?.status).toBe('expired');
  });

  it('expires pending offers while ignoring accepted offers, flags OCR phone bypass images to under_review, syncs snapshots, purges 90d evidence, and routes DLQ failures', async () => {
    const seller = await User.create({
      phoneNumber: '+8801711223344',
      trustScore: 4.9,
      sellerProfile: {
        displayName: 'Updated Store Name',
        avatarUrl: 'https://cdn.bechakena.com/avatars/new.webp',
        kycStatus: 'verified',
        isSellerVerified: true
      }
    });
    const buyer = await User.create({
      phoneNumber: '+8801811223344',
      sellerProfile: { displayName: 'Buyer One', kycStatus: 'pending', isSellerVerified: false }
    });
    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();

    const r2Key = `listings/${seller._id.toString()}/ocr-test.webp`;
    const sampleWebp = await sharp({
      create: { width: 100, height: 100, channels: 3, background: { r: 240, g: 240, b: 240 } }
    })
      .webp()
      .toBuffer();
    await getStorage().putObject(config.R2_PUBLIC_BUCKET, r2Key, sampleWebp, 'image/webp');

    const listing = await Listing.create({
      sellerId: seller._id,
      categoryId: mobiles?._id,
      title: 'OCR Scan Target Phone',
      description: 'Active listing whose photo will be flagged by async OCR worker.',
      condition: 'used_like_new',
      price: 42000,
      contactPhone: '+8801711223344',
      location: { type: 'Point', coordinates: [90.4125, 23.7925] },
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
      images: [
        {
          cdnUrl: `${config.CDN_BASE_URL}/${r2Key}`,
          r2Key,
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
      coverImageUrl: `${config.CDN_BASE_URL}/${r2Key}`,
      sellerSnapshot: { displayName: 'Old Name', isSellerVerified: true, trustScore: 3.0 },
      status: 'active',
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
    });

    const imgDoc = await ListingImage.create({
      listingId: listing._id,
      uploadedBy: seller._id,
      r2Key,
      cdnUrl: `${config.CDN_BASE_URL}/${r2Key}`,
      sortOrder: 0,
      mimeType: 'image/webp',
      sizeBytes: sampleWebp.length,
      exifStripped: true,
      ocrChecked: false,
      ocrFlagged: false
    });

    // 1. Snapshot sync updates embedded sellerSnapshot
    const syncedCount = await processSnapshotSyncJob(seller._id.toString());
    expect(syncedCount).toBe(1);
    const afterSnap = await Listing.findById(listing._id).lean();
    expect(afterSnap?.sellerSnapshot.displayName).toBe('Updated Store Name');
    expect(afterSnap?.sellerSnapshot.trustScore).toBe(4.9);

    // 2. OCR scan detects phone number in photo -> puts active listing under_review
    getMockOcrAdapter().setOverride(r2Key, {
      text: 'Call me directly 01711-223344',
      hasQrCode: false
    });
    const ocrRes = await processImageOcrScanJob({
      imageId: imgDoc._id.toString(),
      r2Key
    });
    expect(ocrRes.flagged).toBe(true);
    expect(ocrRes.escalatedListingId).toBe(listing._id.toString());
    const afterOcrListing = await Listing.findById(listing._id).lean();
    expect(afterOcrListing?.status).toBe('under_review');

    // 3. Offer expiry expires pending offer, ignores already-accepted offer
    const acceptedThread = await ChatThread.create({
      listingId: listing._id,
      buyerId: buyer._id,
      sellerId: seller._id,
      listingSnapshot: {
        title: listing.title,
        price: listing.price,
        thumbnail: listing.coverImageUrl,
        status: 'reserved'
      },
      currentOffer: {
        amount: 40000,
        agreedPrice: 40000,
        proposedBy: buyer._id,
        status: 'accepted',
        expiresAt: new Date(Date.now() - 1000)
      }
    });
    if (!acceptedThread.currentOffer) throw new Error('Expected currentOffer');
    const ignoreRes = await processOfferExpiryJob({
      threadId: acceptedThread._id.toString(),
      offerId: acceptedThread.currentOffer.offerId.toString()
    });
    expect(ignoreRes.outcome).toBe('ignored');

    const buyer2 = await User.create({
      phoneNumber: '+8801911223344',
      sellerProfile: { displayName: 'Buyer Two', kycStatus: 'pending', isSellerVerified: false }
    });
    const pendingThread = await ChatThread.create({
      listingId: listing._id,
      buyerId: buyer2._id,
      sellerId: seller._id,
      listingSnapshot: {
        title: listing.title,
        price: listing.price,
        thumbnail: listing.coverImageUrl,
        status: 'active'
      },
      currentOffer: {
        amount: 39000,
        proposedBy: buyer2._id,
        status: 'pending',
        expiresAt: new Date(Date.now() - 1000)
      }
    });
    if (!pendingThread.currentOffer) throw new Error('Expected pending currentOffer');
    const expOfferRes = await processOfferExpiryJob({
      threadId: pendingThread._id.toString(),
      offerId: pendingThread.currentOffer.offerId.toString()
    });
    expect(expOfferRes.outcome).toBe('expired');
    const refreshedPendingThread = await ChatThread.findById(pendingThread._id).lean();
    expect(refreshedPendingThread?.currentOffer?.status).toBe('expired');

    // 4. Evidence purge unsets expired snapshot while preserving Report document, + orphan cleanup
    const oldReport = await Report.create({
      reporterId: buyer._id,
      targetType: 'LISTING',
      targetId: listing._id,
      reason: 'OTHER',
      description: '90-day old report whose snapshot must be purged.',
      evidenceSnapshot: { secret: 'must-unset' },
      evidenceExpiresAt: new Date(Date.now() - 10_000)
    });
    const oldOrphan = await ListingImage.create({
      listingId: null,
      uploadedBy: seller._id,
      r2Key: 'listings/orphan/old.webp',
      cdnUrl: `${config.CDN_BASE_URL}/listings/orphan/old.webp`,
      sortOrder: 0,
      mimeType: 'image/webp',
      sizeBytes: 1000,
      exifStripped: true,
      createdAt: new Date(Date.now() - 48 * 3600 * 1000)
    });
    await ListingImage.collection.updateOne(
      { _id: oldOrphan._id },
      { $set: { createdAt: new Date(Date.now() - 48 * 3600 * 1000) } }
    );

    const purgeRes = await processEvidencePurgeCron();
    expect(purgeRes.purgedReportSnapshots).toBe(1);
    const keptReport = await Report.findById(oldReport._id).lean();
    expect(keptReport).not.toBeNull();
    expect(keptReport?.evidenceSnapshot).toBeUndefined();

    const orphanRes = await processOrphanImageCleanupCron();
    expect(orphanRes.deletedOrphans).toBe(1);

    // 5. DLQ handler writes SYSTEM audit log on KYC failure & re-enqueues snapshot_sync once
    queueProducer.clear();
    await handleFinalWorkerFailure({
      queue: QUEUE_NAMES.KYC_NOTIFICATION,
      jobId: 'job-kyc-99',
      jobName: 'kyc-status-notify',
      failedReason: 'SMS upstream down',
      attemptsMade: 5,
      data: { userId: seller._id.toString() }
    });
    await handleFinalWorkerFailure({
      queue: QUEUE_NAMES.SNAPSHOT_SYNC,
      jobId: 'job-snap-1',
      jobName: 'sync-seller-snapshot',
      failedReason: 'Transient timeout',
      attemptsMade: 3,
      data: { sellerId: seller._id.toString() }
    });

    const health = await queueProducer.getQueueHealth();
    expect(health.deadLetterTotal).toBe(2);
    expect(
      queueProducer.jobs.some(
        (j) => j.queueName === QUEUE_NAMES.SNAPSHOT_SYNC && j.data['_dlqRequeuedOnce'] === true
      )
    ).toBe(true);
    const sysAudit = await AdminAuditLog.findOne({
      action: 'DLQ_KYC_NOTIFICATION_FAILURE'
    }).lean();
    expect(sysAudit).not.toBeNull();
    expect(ChatMessage).toBeDefined();
  });
});
