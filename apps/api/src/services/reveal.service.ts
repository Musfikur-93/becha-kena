import { ERROR_CODES, LIMITS } from '@becha-kena/shared';

import {
  checkSlidingWindows,
  ipSubnet24,
  type RateLimitDimension
} from '../api/middlewares/rateLimit.js';
import { config } from '../config/env.js';
import { getRedis } from '../config/redis.js';
import { Listing, PhoneRevealLog } from '../models/index.js';
import { phoneRevealsTotal } from '../observability/metrics.js';
import { AppError } from '../utils/AppError.js';
import { hmacSha256 } from '../utils/crypto.js';

const SAFETY_WARNING =
  'Never send money in advance via bKash/Nagad for delivery. Always inspect the item in person.';

const ALLOWED_REVEAL_STATUSES = new Set(['active', 'under_review', 'reserved']);

async function currentWindowUsed(key: string, windowSec: number): Promise<number> {
  const redis = getRedis();
  const cutoff = Date.now() - windowSec * 1000;
  await redis.zremrangebyscore(key, '-inf', cutoff);
  return redis.zcard(key);
}

export class RevealService {
  async revealPhone(
    listingId: string,
    buyerId: string,
    deviceId: string,
    rawIp: string | undefined
  ) {
    const listing = await Listing.findById(listingId);
    if (!listing) {
      throw AppError.notFound('Listing not found.');
    }

    if (!ALLOWED_REVEAL_STATUSES.has(listing.status)) {
      throw AppError.gone('This listing is no longer available.');
    }

    if (listing.sellerId.toString() === buyerId) {
      throw AppError.forbidden(
        'Sellers cannot reveal their own listing contact number.',
        ERROR_CODES.SELF_INTERACTION_BLOCKED
      );
    }

    const userHourKey = `rl:reveal:user_hr:${buyerId}`;
    const userDayKey = `rl:reveal:user_day:${buyerId}`;
    const deviceHourKey = `rl:reveal:device_hr:${deviceId}`;
    const subnetHourKey = `rl:reveal:subnet_hr:${ipSubnet24(rawIp)}`;

    // FR-PDP-02: 7-day free re-view exemption
    const sevenDaysAgo = new Date(
      Date.now() - LIMITS.REVEAL_FREE_REVIEW_DAYS * 24 * 60 * 60 * 1000
    );
    const existingLog = await PhoneRevealLog.findOne({
      buyerId,
      listingId: listing._id,
      revealedAt: { $gte: sevenDaysAgo }
    }).lean();

    if (existingLog) {
      phoneRevealsTotal.inc({ repeat_free: 'true' });
      const [usedHr, usedDay] = await Promise.all([
        currentWindowUsed(userHourKey, 3600),
        currentWindowUsed(userDayKey, 86400)
      ]);
      return {
        listingId: listing._id.toString(),
        contactPhone: listing.contactPhone,
        telUri: `tel:${listing.contactPhone}`,
        isRepeatRevealFree: true,
        remainingHourlyQuota: Math.max(0, LIMITS.REVEAL_USER_HOURLY - usedHr),
        remainingDailyQuota: Math.max(0, LIMITS.REVEAL_USER_DAILY - usedDay),
        safetyWarning: SAFETY_WARNING
      };
    }

    // D-02 Multi-dimension sliding window rate limit:
    // Check in tightest-first order and consume once allowed.
    const dimensions: RateLimitDimension[] = [
      { key: userHourKey, limit: LIMITS.REVEAL_USER_HOURLY, windowSec: 3600 },
      { key: userDayKey, limit: LIMITS.REVEAL_USER_DAILY, windowSec: 86400 },
      { key: deviceHourKey, limit: LIMITS.REVEAL_DEVICE_HOURLY, windowSec: 3600 },
      { key: subnetHourKey, limit: LIMITS.REVEAL_SUBNET_HOURLY, windowSec: 3600 }
    ];

    const rlResult = await checkSlidingWindows(dimensions);
    if (!rlResult.allowed) {
      throw AppError.rateLimited(
        `Phone reveal limit reached. Please try again in ${rlResult.retryAfterSeconds} seconds.`,
        rlResult.retryAfterSeconds
      );
    }

    await PhoneRevealLog.create({
      listingId: listing._id,
      sellerId: listing.sellerId,
      buyerId,
      phoneRevealed: listing.contactPhone,
      ipAddress: hmacSha256(config.PHONE_HMAC_SECRET, rawIp ?? '127.0.0.1'),
      deviceId,
      revealedAt: new Date()
    });
    phoneRevealsTotal.inc({ repeat_free: 'false' });

    const [usedHr, usedDay] = await Promise.all([
      currentWindowUsed(userHourKey, 3600),
      currentWindowUsed(userDayKey, 86400)
    ]);

    return {
      listingId: listing._id.toString(),
      contactPhone: listing.contactPhone,
      telUri: `tel:${listing.contactPhone}`,
      isRepeatRevealFree: false,
      remainingHourlyQuota: Math.max(0, LIMITS.REVEAL_USER_HOURLY - usedHr),
      remainingDailyQuota: Math.max(0, LIMITS.REVEAL_USER_DAILY - usedDay),
      safetyWarning: SAFETY_WARNING
    };
  }
}

export const revealService = new RevealService();
