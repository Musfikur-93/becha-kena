import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { InMemoryStorageAdapter, setStorage } from '../../src/adapters/storage/index.js';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { InMemoryQueueProducer, QUEUE_NAMES, setQueueProducer } from '../../src/jobs/queues.js';
import { ListingImage, User } from '../../src/models/index.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../../src/services/token.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B10: Media Upload & EXIF Stripping Pipeline', () => {
  const storage = new InMemoryStorageAdapter();
  const queueProducer = new InMemoryQueueProducer();
  const app = createApp();

  beforeAll(async () => {
    await connectTestDb();
    setupTestRedis();
    setStorage(storage);
    setQueueProducer(queueProducer);
  });

  beforeEach(async () => {
    await clearTestDb();
    await clearTestRedis();
    storage.clear();
    queueProducer.clear();
  });

  afterAll(async () => {
    setQueueProducer(null);
    teardownTestRedis();
    await disconnectTestDb();
  });

  it('strips 100% of EXIF/GPS metadata, compresses to <300KB WebP, creates ListingImage orphan, and queues OCR', async () => {
    const seller = await User.create({
      phoneNumber: '+8801711223344',
      sellerProfile: { displayName: 'Verified Seller', kycStatus: 'verified', isSellerVerified: true }
    });
    const token = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });

    // Generate a real JPEG embedding GPS EXIF metadata
    const jpegWithExif = await sharp({
      create: {
        width: 800,
        height: 600,
        channels: 3,
        background: { r: 210, g: 120, b: 80 }
      }
    })
      .jpeg()
      .withExif({
        IFD0: { Make: 'Apple', Model: 'iPhone 13 Pro' },
        IFD3: {
          GPSLatitudeRef: 'N',
          GPSLatitude: '23/1 48/1 37/1',
          GPSLongitudeRef: 'E',
          GPSLongitude: '90/1 24/1 45/1'
        }
      })
      .toBuffer();

    const inputMeta = await sharp(jpegWithExif).metadata();
    expect(inputMeta.exif).toBeDefined();

    const res = await request(app)
      .post('/api/v1/media/upload-photo')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .field('purpose', 'LISTING_PHOTO')
      .field('sortOrder', '0')
      .attach('file', jpegWithExif, { filename: 'iphone.jpg', contentType: 'image/jpeg' });

    expect(res.status).toBe(201);
    expect(res.body.data.mimeType).toBe('image/webp');
    expect(res.body.data.exifStripped).toBe(true);
    expect(res.body.data.sizeBytes).toBeLessThan(307_200);
    expect(res.body.data.imageId).toBeDefined();

    // Verify stored WebP bytes in R2 have ZERO EXIF metadata
    const storedBytes = await storage.getObject(config.R2_PUBLIC_BUCKET, res.body.data.r2Key);
    const outMeta = await sharp(storedBytes).metadata();
    expect(outMeta.format).toBe('webp');
    expect(outMeta.exif).toBeUndefined();

    // Verify orphan ListingImage record & OCR queue job
    const dbImg = await ListingImage.findById(res.body.data.imageId).lean();
    expect(dbImg?.listingId).toBeNull();
    expect(dbImg?.uploadedBy.toString()).toBe(seller._id.toString());
    expect(
      queueProducer.jobs.some((j) => j.queueName === QUEUE_NAMES.IMAGE_OCR_SCAN)
    ).toBe(true);
  });

  it('accepts a PNG disguised with .jpg extension via magic-byte detection', async () => {
    const user = await User.create({ phoneNumber: '+8801722000001' });
    const token = signAccessToken({ userId: user._id.toString(), role: 'USER', isSellerVerified: false });

    const pngBuf = await sharp({
      create: { width: 100, height: 100, channels: 3, background: { r: 10, g: 20, b: 30 } }
    })
      .png()
      .toBuffer();

    const res = await request(app)
      .post('/api/v1/media/upload-photo')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${token}`)
      .field('purpose', 'CHAT_ATTACHMENT')
      .attach('file', pngBuf, { filename: 'disguised.jpg', contentType: 'image/jpeg' });

    expect(res.status).toBe(201);
    expect(res.body.data.mimeType).toBe('image/webp');
  });

  it('rejects .exe disguised as .jpg, >10MB uploads, and unverified buyers uploading LISTING_PHOTO', async () => {
    const buyer = await User.create({ phoneNumber: '+8801733000001' });
    const buyerToken = signAccessToken({
      userId: buyer._id.toString(),
      role: 'USER',
      isSellerVerified: false
    });

    const seller = await User.create({
      phoneNumber: '+8801733000002',
      sellerProfile: { displayName: 'Seller', kycStatus: 'verified', isSellerVerified: true }
    });
    const sellerToken = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });

    // Windows PE executable MZ header disguised as .jpg
    const exeBuf = Buffer.from('4d5a90000300000004000000ffff0000b8000000', 'hex');
    const exeRes = await request(app)
      .post('/api/v1/media/upload-photo')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`)
      .field('purpose', 'LISTING_PHOTO')
      .attach('file', exeBuf, { filename: 'virus.jpg', contentType: 'image/jpeg' });
    expect(exeRes.status).toBe(400);
    expect(exeRes.body.error.code).toBe('INVALID_IMAGE_FORMAT');

    // 11MB oversized upload caught by Multer
    const bigBuf = Buffer.alloc(11 * 1024 * 1024, 1);
    const bigRes = await request(app)
      .post('/api/v1/media/upload-photo')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`)
      .field('purpose', 'LISTING_PHOTO')
      .attach('file', bigBuf, { filename: 'huge.jpg', contentType: 'image/jpeg' });
    expect(bigRes.status).toBe(400);
    expect(bigRes.body.error.code).toBe('INVALID_IMAGE_FORMAT');

    // Unverified buyer uploading LISTING_PHOTO -> 403 FORBIDDEN_KYC_REQUIRED
    const pngBuf = await sharp({
      create: { width: 50, height: 50, channels: 3, background: { r: 0, g: 0, b: 0 } }
    })
      .png()
      .toBuffer();

    const unverifiedRes = await request(app)
      .post('/api/v1/media/upload-photo')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerToken}`)
      .field('purpose', 'LISTING_PHOTO')
      .attach('file', pngBuf, { filename: 'item.png', contentType: 'image/png' });
    expect(unverifiedRes.status).toBe(403);
    expect(unverifiedRes.body.error.code).toBe('FORBIDDEN_KYC_REQUIRED');
  });
});
