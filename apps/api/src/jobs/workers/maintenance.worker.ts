import { getStorage } from '../../adapters/storage/index.js';
import { config } from '../../config/env.js';
import { ChatMessage, ChatThread, Listing, ListingImage, Report } from '../../models/index.js';

/**
 * Daily compliance retention job (FR-MOD-02, FR-LST-04):
 * 1. `$unset` `evidenceSnapshot` on reports where `evidenceExpiresAt <= now` (preserving report ticket).
 * 2. Redacts message bodies in locked threads linked to listings deleted > 90 days ago (preserving metadata).
 */
export async function processEvidencePurgeCron(
  now: Date = new Date()
): Promise<{ purgedReportSnapshots: number; redactedMessages: number }> {
  const reportRes = await Report.updateMany(
    {
      evidenceExpiresAt: { $lte: now },
      evidenceSnapshot: { $ne: null }
    },
    {
      $unset: { evidenceSnapshot: 1 }
    }
  );

  const ninetyDaysAgo = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
  const oldDeletedListings = await Listing.find({
    status: 'deleted',
    deletedAt: { $lte: ninetyDaysAgo }
  })
    .select('_id')
    .limit(500)
    .lean();

  let redactedMessages = 0;
  if (oldDeletedListings.length > 0) {
    const lockedThreads = await ChatThread.find({
      listingId: { $in: oldDeletedListings.map((l) => l._id) },
      isLocked: true
    })
      .select('_id')
      .lean();

    if (lockedThreads.length > 0) {
      const msgRes = await ChatMessage.updateMany(
        {
          threadId: { $in: lockedThreads.map((t) => t._id) },
          body: { $ne: '[REDACTED_AFTER_90D_RETENTION]' }
        },
        {
          $set: {
            body: '[REDACTED_AFTER_90D_RETENTION]',
            mediaUrl: null
          }
        }
      );
      redactedMessages = msgRes.modifiedCount;
    }
  }

  return {
    purgedReportSnapshots: reportRes.modifiedCount,
    redactedMessages
  };
}

/**
 * Hourly orphan cleanup job: deletes unattached `ListingImage` uploads older than 24 hours.
 */
export async function processOrphanImageCleanupCron(
  now: Date = new Date()
): Promise<{ deletedOrphans: number }> {
  const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const orphans = await ListingImage.find({
    listingId: null,
    createdAt: { $lte: cutoff }
  })
    .select('_id r2Key')
    .limit(200)
    .lean();

  if (orphans.length === 0) {
    return { deletedOrphans: 0 };
  }

  const storage = getStorage();
  await Promise.all(
    orphans.map(async (img) => {
      try {
        await storage.deleteObject(config.R2_PUBLIC_BUCKET, img.r2Key);
      } catch {
        // Ignore storage object already missing
      }
    })
  );

  const res = await ListingImage.deleteMany({
    _id: { $in: orphans.map((o) => o._id) }
  });

  return { deletedOrphans: res.deletedCount };
}
