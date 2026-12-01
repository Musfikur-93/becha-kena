import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { Category } from '../../src/models/index.js';
import { runSeed } from '../../src/scripts/seed.js';
import { categoryService } from '../../src/services/category.service.js';
import { geoService } from '../../src/services/geo.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { clearTestRedis, setupTestRedis, teardownTestRedis } from '../helpers/redis.js';

describe('Phase B09: Categories & Geo Domain', () => {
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

  it('returns nested category tree matching api-spec §6.1, hits Redis cache on 2nd request, and supports 304 ETag', async () => {
    const findSpy = vi.spyOn(Category, 'find');

    const first = await request(app).get('/api/v1/categories');
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toContain('max-age=300');
    expect(first.headers['etag']).toBeDefined();
    expect(findSpy).toHaveBeenCalledTimes(1);

    const electronics = (first.body.data as { slug: string; children: { slug: string; minPriceBDT: number }[] }[]).find(
      (c) => c.slug === 'electronics'
    );
    expect(electronics).toBeDefined();
    expect(electronics?.children.some((c) => c.slug === 'mobiles-tablets' && c.minPriceBDT === 500)).toBe(
      true
    );

    // Second call MUST serve from Redis cache without querying MongoDB
    const second = await request(app).get('/api/v1/categories');
    expect(second.status).toBe(200);
    expect(findSpy).toHaveBeenCalledTimes(1);

    // Matching If-None-Match returns 304 Not Modified
    const cached304 = await request(app)
      .get('/api/v1/categories')
      .set('If-None-Match', first.headers['etag'] as string);
    expect(cached304.status).toBe(304);

    // Cache invalidation forces DB refresh
    await categoryService.invalidateTree();
    await request(app).get('/api/v1/categories');
    expect(findSpy).toHaveBeenCalledTimes(2);
    findSpy.mockRestore();
  });

  it('fetches single category by slug and returns 404 for unknown/inactive slug', async () => {
    const okRes = await request(app).get('/api/v1/categories/mobiles-tablets');
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.name).toBe('Mobiles & Tablets');

    const miss = await request(app).get('/api/v1/categories/non-existent-slug');
    expect(miss.status).toBe(404);
    expect(miss.body.error.code).toBe('RESOURCE_NOT_FOUND');
  });

  it('serves filtered Bangladesh geo locations and supports 15km reverseGeocode edge fallback', async () => {
    const allRes = await request(app).get('/api/v1/geo/locations');
    expect(allRes.status).toBe(200);
    expect(allRes.body.data.divisions).toHaveLength(8);

    const dhakaFiltered = await request(app)
      .get('/api/v1/geo/locations')
      .query({ division: 'Dhaka', district: 'Gazipur' });
    expect(dhakaFiltered.status).toBe(200);
    expect(dhakaFiltered.body.data.divisions).toHaveLength(1);
    expect(dhakaFiltered.body.data.divisions[0].districts).toHaveLength(1);
    expect(dhakaFiltered.body.data.divisions[0].districts[0].name).toBe('Gazipur');

    // Coordinate ~1.5km from Gulshan centroid resolves to Gulshan
    const rev = geoService.reverseGeocode(90.415, 23.795);
    expect(rev).not.toBeNull();
    expect(rev?.thana).toBe('Gulshan');

    // Out-of-bounds ocean/foreign coordinate >15km from any centroid returns null
    expect(geoService.reverseGeocode(89.0, 20.0)).toBeNull();

    // Unknown location throws 400
    expect(() => geoService.thanaCentroid('Dhaka', 'Dhaka', 'NoSuchThana')).toThrow();
  });
});
