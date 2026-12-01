import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { getRedis } from '../../src/config/redis.js';
import { Category, Listing, PhoneRevealLog, User } from '../../src/models/index.js';
import { runSeed } from '../../src/scripts/seed.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../../src/services/token.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

function containsSensitiveKey(obj: unknown, forbiddenKeys: Set<string>): boolean {
  if (Array.isArray(obj)) {
    return obj.some((item) => containsSensitiveKey(item, forbiddenKeys));
  }
  if (typeof obj === 'object' && obj !== null) {
    for (const [k, v] of Object.entries(obj)) {
      if (forbiddenKeys.has(k)) return true;
      if (containsSensitiveKey(v, forbiddenKeys)) return true;
    }
  }
  return false;
}

describe('Phase B12: Geospatial Search, PDP Views Buffer & Click-to-Reveal Firewall', () => {
  const app = createApp();

  beforeAll(async () => {
    await connectTestDb();
    setupTestRedis();
  });

  beforeEach(async () => {
    await clearTestDb();
    await clearTestRedis();
    await runSeed();
  });

  afterAll(async () => {
    teardownTestRedis();
    await disconnectTestDb();
  });

  async function seedSearchFixtures() {
    const seller = await User.create({
      phoneNumber: '+8801711223344',
      sellerProfile: {
        displayName: 'Gulshan Gadget Store',
        kycStatus: 'verified',
        isSellerVerified: true
      }
    });
    const buyer = await User.create({
      phoneNumber: '+8801811223344',
      sellerProfile: {
        displayName: 'Dhaka Buyer',
        kycStatus: 'pending',
        isSellerVerified: false
      }
    });
    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
    expect(mobiles).not.toBeNull();

    const makeImgs = () => [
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

    const baseDoc = {
      sellerId: seller._id,
      categoryId: mobiles?._id,
      description: 'Excellent condition gadget thoroughly tested before listing.',
      condition: 'used_like_new' as const,
      contactPhone: '+8801711223344',
      address: { division: 'Dhaka', district: 'Dhaka', thana: 'Gulshan' },
      images: makeImgs(),
      coverImageUrl: `${config.CDN_BASE_URL}/listings/seed/a.webp`,
      sellerSnapshot: {
        displayName: 'Gulshan Gadget Store',
        isSellerVerified: true,
        trustScore: 4.8,
        avatarUrl: null
      },
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
    };

    // Distances from Gulshan center [90.4125, 23.7925]:
    // near1: ~1.0 km north; mid4: ~4.0 km north; far15: ~15.0 km north
    const near1 = await Listing.create({
      ...baseDoc,
      title: 'iPhone 13 Near 1km',
      price: 68000,
      location: { type: 'Point', coordinates: [90.4125, 23.8015] },
      status: 'active'
    });

    const mid4 = await Listing.create({
      ...baseDoc,
      title: 'iPhone 14 Mid 4km',
      price: 78000,
      location: { type: 'Point', coordinates: [90.4125, 23.8285] },
      status: 'active'
    });

    const far15 = await Listing.create({
      ...baseDoc,
      title: 'MacBook Air Far 15km',
      price: 95000,
      location: { type: 'Point', coordinates: [90.4125, 23.9275] },
      status: 'active'
    });

    const soldListing = await Listing.create({
      ...baseDoc,
      title: 'Sold iPhone 12 Excluded',
      price: 40000,
      location: { type: 'Point', coordinates: [90.4125, 23.7926] },
      status: 'sold',
      soldToBuyerId: buyer._id,
      soldAt: new Date()
    });

    return { seller, buyer, near1, mid4, far15, soldListing };
  }

  it('filters accurately by radius, supports cursor pagination without duplicates, excludes sold ads, and never leaks coordinates or raw phones', async () => {
    const { near1, mid4, soldListing } = await seedSearchFixtures();

    // 2km radius around Gulshan center should return ONLY near1
    const r2 = await request(app).get(
      '/api/v1/listings?lat=23.7925&lng=90.4125&radiusKm=2&sort=nearest'
    );
    expect(r2.status).toBe(200);
    expect(r2.body.data).toHaveLength(1);
    expect(r2.body.data[0]._id).toBe(near1._id.toString());
    expect(r2.body.data[0].maskedPhone).toBe('+88017XX-XXXXXX');
    expect(r2.body.meta.expandedRadiusKm).toBeNull();
    expect(containsSensitiveKey(r2.body.data, new Set(['coordinates', 'contactPhone']))).toBe(
      false
    );

    // 5km radius includes near1 + mid4 (soldListing excluded)
    const r5 = await request(app).get(
      '/api/v1/listings?lat=23.7925&lng=90.4125&radiusKm=5&sort=nearest'
    );
    expect(r5.status).toBe(200);
    const r5Ids = r5.body.data.map((d: { _id: string }) => d._id);
    expect(r5Ids).toEqual([near1._id.toString(), mid4._id.toString()]);
    expect(r5Ids).not.toContain(soldListing._id.toString());

    // Cursor pagination with limit=2 across all 3 active listings
    const p1 = await request(app).get(
      '/api/v1/listings?lat=23.7925&lng=90.4125&radiusKm=25&sort=nearest&limit=2'
    );
    expect(p1.status).toBe(200);
    expect(p1.body.data).toHaveLength(2);
    expect(p1.body.meta.hasMore).toBe(true);
    expect(typeof p1.body.meta.nextCursor).toBe('string');

    const p2 = await request(app).get(
      `/api/v1/listings?lat=23.7925&lng=90.4125&radiusKm=25&sort=nearest&limit=2&cursor=${encodeURIComponent(p1.body.meta.nextCursor)}`
    );
    expect(p2.status).toBe(200);
    expect(p2.body.data).toHaveLength(1);
    expect(p2.body.meta.hasMore).toBe(false);

    const allIds = [...p1.body.data, ...p2.body.data].map((d: { _id: string }) => d._id);
    expect(new Set(allIds).size).toBe(3);

    // Auto-radius expansion: remove near1 and search radiusKm=2 -> auto-expands to 10km returning mid4
    await Listing.deleteOne({ _id: near1._id });
    const expanded = await request(app).get(
      '/api/v1/listings?lat=23.7925&lng=90.4125&radiusKm=2&sort=nearest'
    );
    expect(expanded.status).toBe(200);
    expect(expanded.body.data).toHaveLength(1);
    expect(expanded.body.data[0]._id).toBe(mid4._id.toString());
    expect(expanded.body.meta.expandedRadiusKm).toBe(10);
  });

  it('serves PDP with 410 on sold, isOwner flag, Redis view deduplication per 30m, and never increments for owner', async () => {
    const { seller, buyer, near1, soldListing } = await seedSearchFixtures();
    const sellerToken = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });
    const buyerToken = signAccessToken({
      userId: buyer._id.toString(),
      role: 'USER',
      isSellerVerified: false
    });

    // Sold listing -> 410 LISTING_UNAVAILABLE
    const soldRes = await request(app).get(`/api/v1/listings/${soldListing._id.toString()}`);
    expect(soldRes.status).toBe(410);
    expect(soldRes.body.error.code).toBe('LISTING_UNAVAILABLE');

    // Owner view -> isOwner: true, viewsCount stays 0
    const ownerRes = await request(app)
      .get(`/api/v1/listings/${near1._id.toString()}`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`);
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.body.data.isOwner).toBe(true);
    expect(ownerRes.body.data.viewsCount).toBe(0);
    expect(ownerRes.body.data.maskedPhone).toBe('+88017XX-XXXXXX');
    expect(containsSensitiveKey(ownerRes.body.data, new Set(['coordinates', 'contactPhone']))).toBe(
      false
    );

    // Buyer visits twice within 30 minutes -> Redis buffer increments strictly once
    const b1 = await request(app)
      .get(`/api/v1/listings/${near1._id.toString()}?lat=23.7925&lng=90.4125`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerToken}`);
    expect(b1.status).toBe(200);
    expect(b1.body.data.isOwner).toBe(false);
    expect(b1.body.data.viewsCount).toBe(1);
    expect(typeof b1.body.data.distanceKm).toBe('number');

    const b2 = await request(app)
      .get(`/api/v1/listings/${near1._id.toString()}`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerToken}`);
    expect(b2.status).toBe(200);
    expect(b2.body.data.viewsCount).toBe(1);
    expect(await getRedis().get(`views:${near1._id.toString()}`)).toBe('1');
  });

  it('enforces 5/hr reveal rate limit, 7-day free re-view exemption without consuming quota, blocks self-reveal, and hashes IPs', async () => {
    const { seller, buyer, near1 } = await seedSearchFixtures();
    const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();

    // Seed 5 additional unique listings so buyer can reveal 5, get 429 on 6th, yet re-reveal #1 freely
    const extraListings = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        Listing.create({
          sellerId: seller._id,
          categoryId: mobiles?._id,
          title: `Extra Phone #${i + 1}`,
          description: 'Authentic extra phone fixture for phone reveal rate limit test.',
          condition: 'used_good',
          price: 20000 + i * 500,
          contactPhone: `+880171122334${i}`,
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
          sellerSnapshot: {
            displayName: 'Gulshan Gadget Store',
            isSellerVerified: true,
            trustScore: 4.8,
            avatarUrl: null
          },
          status: 'active',
          expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
        })
      )
    );

    const sellerToken = signAccessToken({
      userId: seller._id.toString(),
      role: 'USER',
      isSellerVerified: true
    });
    const buyerToken = signAccessToken({
      userId: buyer._id.toString(),
      role: 'USER',
      isSellerVerified: false
    });

    // Self-reveal blocked -> 403
    const selfReveal = await request(app)
      .post(`/api/v1/listings/${near1._id.toString()}/reveal-phone`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${sellerToken}`)
      .set('X-Device-Id', 'device-seller-001')
      .send({});
    expect(selfReveal.status).toBe(403);
    expect(selfReveal.body.error.code).toBe('SELF_INTERACTION_BLOCKED');

    // 5 unique reveals -> 200 with decreasing hourly quota
    for (let i = 0; i < 5; i += 1) {
      const target = extraListings[i];
      if (!target) throw new Error('Expected extra listing fixture');
      const res = await request(app)
        .post(`/api/v1/listings/${target._id.toString()}/reveal-phone`)
        .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerToken}`)
        .set('X-Device-Id', 'device-buyer-001')
        .send({});
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.data.isRepeatRevealFree).toBe(false);
      expect(res.body.data.remainingHourlyQuota).toBe(4 - i);
    }

    // 6th unique reveal -> 429 RATE_LIMIT_EXCEEDED
    const sixth = await request(app)
      .post(`/api/v1/listings/${near1._id.toString()}/reveal-phone`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerToken}`)
      .set('X-Device-Id', 'device-buyer-001')
      .send({});
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(sixth.body.error.retryAfterSeconds).toBeGreaterThan(0);

    // Re-reveal listing #0 within 7 days -> 200 isRepeatRevealFree: true (no quota consumed)
    const firstExtra = extraListings[0];
    if (!firstExtra) throw new Error('Expected first extra listing fixture');
    const repeat = await request(app)
      .post(`/api/v1/listings/${firstExtra._id.toString()}/reveal-phone`)
      .set('Cookie', `${ACCESS_COOKIE_NAME}=${buyerToken}`)
      .set('X-Device-Id', 'device-buyer-001')
      .send({});
    expect(repeat.status).toBe(200);
    expect(repeat.body.data.isRepeatRevealFree).toBe(true);
    expect(repeat.body.data.contactPhone).toBe(firstExtra.contactPhone);

    // Stored PhoneRevealLog ipAddress must be an HMAC SHA-256 hex string (64 chars, never raw IP)
    const savedLog = await PhoneRevealLog.findOne({ listingId: firstExtra._id })
      .select('+ipAddress')
      .lean();
    expect(savedLog).not.toBeNull();
    expect(savedLog?.ipAddress).toMatch(/^[a-f0-9]{64}$/);
  });
});
