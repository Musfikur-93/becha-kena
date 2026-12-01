import { Types } from 'mongoose';

import { getRedis } from '../../config/redis.js';
import { Listing } from '../../models/index.js';

const ATOMIC_GETDEL_LUA = `
local val = redis.call('GET', KEYS[1])
if val then
  redis.call('DEL', KEYS[1])
end
return val
`;

async function atomicPopViewCount(key: string): Promise<number> {
  const redis = getRedis();
  let raw: string | null = null;

  if (typeof (redis as unknown as { getdel?: (k: string) => Promise<string | null> }).getdel === 'function') {
    try {
      raw = await (redis as unknown as { getdel: (k: string) => Promise<string | null> }).getdel(key);
    } catch {
      raw = null;
    }
  }

  if (raw === null) {
    try {
      raw = (await redis.eval(ATOMIC_GETDEL_LUA, 1, key)) as string | null;
    } catch {
      raw = await redis.get(key);
      if (raw !== null) {
        await redis.del(key);
      }
    }
  }

  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Every 5 minutes: scans Redis `views:{listingId}` keys, atomically pops their buffered
 * counts, and flushes `$inc: { viewsCount }` via MongoDB `bulkWrite` (architecture.md §4.2).
 */
export async function processViewsFlushCron(): Promise<{
  flushedListings: number;
  totalViewsAdded: number;
}> {
  const redis = getRedis();
  const discoveredKeys = new Set<string>();
  let cursor = '0';

  do {
    const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', 'views:*', 'COUNT', 100);
    for (const k of batch) {
      discoveredKeys.add(k);
    }
    cursor = String(nextCursor);
  } while (cursor !== '0');

  if (discoveredKeys.size === 0) {
    return { flushedListings: 0, totalViewsAdded: 0 };
  }

  const bulkOps: Array<{
    updateOne: {
      filter: { _id: Types.ObjectId };
      update: { $inc: { viewsCount: number } };
    };
  }> = [];
  let totalViewsAdded = 0;

  for (const key of discoveredKeys) {
    const listingId = key.slice('views:'.length);
    if (!Types.ObjectId.isValid(listingId)) continue;

    const delta = await atomicPopViewCount(key);
    if (delta > 0) {
      totalViewsAdded += delta;
      bulkOps.push({
        updateOne: {
          filter: { _id: new Types.ObjectId(listingId) },
          update: { $inc: { viewsCount: delta } }
        }
      });
    }
  }

  if (bulkOps.length > 0) {
    await Listing.bulkWrite(bulkOps, { ordered: false });
  }

  return {
    flushedListings: bulkOps.length,
    totalViewsAdded
  };
}
