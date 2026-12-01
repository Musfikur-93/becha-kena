import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import autocannon from 'autocannon';
import type { Redis } from 'ioredis';

import { createApp } from '../app.js';
import { config } from '../config/env.js';
import { connectMongo, disconnectMongo } from '../config/mongo.js';
import { disconnectRedis, getRedis, setRedisClient } from '../config/redis.js';
import { Category, Listing, User } from '../models/index.js';
import { ACCESS_COOKIE_NAME, signAccessToken } from '../services/token.service.js';

import { runSeed } from './seed.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function main(): Promise<void> {
  const useInMemory = process.env['LOAD_SANITY_INMEMORY'] === '1';
  let stopMemMongo: (() => Promise<void>) | null = null;

  if (useInMemory) {
    const { MongoMemoryReplSet } = await import('mongodb-memory-server');
    const RedisMockModule = await import('ioredis-mock');
    const RedisMockCtor = RedisMockModule.default;
    const replSet = await MongoMemoryReplSet.create({
      binary: {
        downloadDir: path.resolve(__dirname, '../../../../node_modules/.cache/mongodb-memory-server')
      },
      replSet: { count: 1, storageEngine: 'wiredTiger' }
    });
    stopMemMongo = async () => {
      await replSet.stop();
    };
    await connectMongo(replSet.getUri());
    setRedisClient(new RedisMockCtor() as unknown as Redis);
  } else {
    await connectMongo();
    await getRedis().connect();
  }
  await runSeed();

  const seller = await User.findOneAndUpdate(
    { phoneNumber: '+8801799998888' },
    {
      $setOnInsert: {
        phoneNumber: '+8801799998888',
        sellerProfile: {
          displayName: 'Load Sanity Seller',
          kycStatus: 'verified',
          isSellerVerified: true
        }
      }
    },
    { upsert: true, new: true }
  );
  const buyer = await User.findOneAndUpdate(
    { phoneNumber: '+8801899998888' },
    {
      $setOnInsert: {
        phoneNumber: '+8801899998888',
        sellerProfile: {
          displayName: 'Load Sanity Buyer',
          kycStatus: 'pending',
          isSellerVerified: false
        }
      }
    },
    { upsert: true, new: true }
  );

  const mobiles = await Category.findOne({ slug: 'mobiles-tablets' }).lean();
  const listing = await Listing.create({
    sellerId: seller._id,
    categoryId: mobiles?._id,
    title: 'Autocannon Benchmark Listing',
    description: 'Benchmark listing seeded for GET /listings and POST /reveal-phone latency sanity.',
    condition: 'used_like_new',
    price: 45000,
    contactPhone: '+8801799998888',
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
    sellerSnapshot: { displayName: 'Load Sanity Seller', isSellerVerified: true, trustScore: 4.8 },
    status: 'active',
    expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
  });

  const buyerToken = signAccessToken({
    userId: buyer._id.toString(),
    role: 'USER',
    isSellerVerified: false,
    deviceId: 'bench-device-1'
  });

  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  try {
    const searchRun = await autocannon({
      url: `http://127.0.0.1:${port}/api/v1/listings?lat=23.7925&lng=90.4125&radiusKm=10`,
      connections: 10,
      duration: 5
    });

    const revealRun = await autocannon({
      url: `http://127.0.0.1:${port}/api/v1/listings/${listing._id.toString()}/reveal-phone`,
      method: 'POST',
      connections: 5,
      duration: 5,
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${ACCESS_COOKIE_NAME}=${buyerToken}`,
        'X-Device-Id': 'bench-device-1'
      },
      body: '{}'
    });

    process.stdout.write(
      JSON.stringify(
        {
          search: {
            requestsTotal: searchRun.requests.total,
            p50Ms: searchRun.latency.p50,
            p97_5Ms: searchRun.latency.p97_5,
            p99Ms: searchRun.latency.p99
          },
          revealPhone: {
            requestsTotal: revealRun.requests.total,
            p50Ms: revealRun.latency.p50,
            p97_5Ms: revealRun.latency.p97_5,
            p99Ms: revealRun.latency.p99
          }
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await disconnectMongo();
    await disconnectRedis();
    if (stopMemMongo) {
      await stopMemMongo();
    }
  }
}

main().catch((err) => {
  process.stderr.write(`Load sanity failed: ${String(err)}\n`);
  process.exit(1);
});
