import { withTransaction } from '../../config/mongo.js';
import { Listing, User } from '../../models/index.js';
import { notificationService } from '../../services/notification.service.js';

/**
 * Hourly cron: transitions active listings with `expiresAt <= now` to `'expired'`,
 * atomically decrementing `activeListingCount` strictly once per listing (idempotent on re-run).
 */
export async function processListingExpiryCron(
  now: Date = new Date()
): Promise<{ expiredCount: number }> {
  const candidates = await Listing.find({
    status: 'active',
    expiresAt: { $lte: now }
  })
    .select('_id sellerId title')
    .limit(500)
    .lean();

  let expiredCount = 0;

  for (const candidate of candidates) {
    const didExpire = await withTransaction<boolean>(async (session) => {
      const updated = await Listing.findOneAndUpdate(
        {
          _id: candidate._id,
          status: 'active',
          expiresAt: { $lte: now }
        },
        {
          $set: { status: 'expired' },
          $inc: { __v: 1 }
        },
        { session, new: true }
      );

      if (!updated) {
        return false;
      }

      await User.findOneAndUpdate(
        { _id: candidate.sellerId, activeListingCount: { $gt: 0 } },
        { $inc: { activeListingCount: -1 } },
        { session }
      );

      return true;
    });

    if (didExpire) {
      expiredCount += 1;
      await notificationService.notify(candidate.sellerId, 'LISTING_EXPIRED', {
        title: 'Listing Expired (30 Days)',
        body: `Your listing "${candidate.title}" has expired. Renew in 1 click from your Seller Dashboard.`,
        data: { listingId: candidate._id.toString() }
      });
    }
  }

  return { expiredCount };
}

/**
 * Hourly cron: warns sellers on Day 27 (within 72h of expiry) when `expiryWarnedAt` is null.
 */
export async function processListingExpiryWarningCron(
  now: Date = new Date()
): Promise<{ warnedCount: number }> {
  const warningHorizon = new Date(now.getTime() + 72 * 60 * 60 * 1000);
  const candidates = await Listing.find({
    status: 'active',
    expiresAt: { $gt: now, $lte: warningHorizon },
    expiryWarnedAt: null
  })
    .select('_id sellerId title expiresAt')
    .limit(500)
    .lean();

  let warnedCount = 0;

  for (const item of candidates) {
    const claimed = await Listing.findOneAndUpdate(
      {
        _id: item._id,
        status: 'active',
        expiryWarnedAt: null
      },
      { $set: { expiryWarnedAt: now } },
      { new: true }
    );

    if (claimed) {
      warnedCount += 1;
      await notificationService.notify(item.sellerId, 'LISTING_EXPIRING', {
        title: 'Listing Expiring Soon',
        body: `Your listing "${item.title}" expires in less than 3 days. Tap to renew for another 30 days.`,
        data: {
          listingId: item._id.toString(),
          expiresAt: new Date(item.expiresAt).toISOString()
        }
      });
    }
  }

  return { warnedCount };
}
