import { LIMITS } from '@becha-kena/shared';
import { Worker, type Job } from 'bullmq';
import { Types } from 'mongoose';

import { createBullMqConnection } from '../../config/redis.js';
import { Review, User } from '../../models/index.js';
import { QUEUE_NAMES, getQueueProducer } from '../queues.js';

export interface WeightedReviewSample {
  rating: number;
  createdAt: Date;
}

/**
 * Pure formula per database.md §6.2 & prompt.md B16:
 * - Reviews within 90 days weigh 1.0; older than 90 days weigh 0.70
 * - trustScore = round1(clamp(baseRating * min(1, completedDealsCount / 10), 0.0, 5.0))
 * - 0 reviews -> 0.0
 */
export function computeTrustScore(
  reviews: WeightedReviewSample[],
  completedDealsCount: number,
  now: Date = new Date()
): number {
  if (reviews.length === 0 || completedDealsCount <= 0) {
    return 0.0;
  }

  const ninetyDaysAgoMs = now.getTime() - 90 * 24 * 60 * 60 * 1000;
  let weightedSum = 0;
  let totalWeight = 0;

  for (const rev of reviews) {
    const weight = new Date(rev.createdAt).getTime() >= ninetyDaysAgoMs ? 1.0 : 0.7;
    weightedSum += rev.rating * weight;
    totalWeight += weight;
  }

  if (totalWeight <= 0) {
    return 0.0;
  }

  const baseRating = weightedSum / totalWeight;
  const dealMultiplier = Math.min(1.0, completedDealsCount / 10);
  const rawScore = baseRating * dealMultiplier;
  const clamped = Math.max(LIMITS.TRUST_SCORE_MIN, Math.min(LIMITS.TRUST_SCORE_MAX, rawScore));
  return Math.round(clamped * 10) / 10;
}

interface TrustAggregateRow {
  baseRating: number;
  reviewCount: number;
}

export async function processTrustScoreRecalcJob(sellerId: string): Promise<number> {
  const seller = await User.findById(sellerId).select('_id completedDealsCount status').lean();
  if (!seller || seller.status === 'deleted') {
    return 0.0;
  }

  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const aggRows = await Review.aggregate<TrustAggregateRow>([
    { $match: { revieweeId: new Types.ObjectId(sellerId) } },
    {
      $project: {
        rating: 1,
        weight: {
          $cond: [{ $gte: ['$createdAt', ninetyDaysAgo] }, 1.0, 0.7]
        }
      }
    },
    {
      $group: {
        _id: null,
        weightedSum: { $sum: { $multiply: ['$rating', '$weight'] } },
        totalWeight: { $sum: '$weight' },
        reviewCount: { $sum: 1 }
      }
    },
    {
      $project: {
        baseRating: {
          $cond: [{ $gt: ['$totalWeight', 0] }, { $divide: ['$weightedSum', '$totalWeight'] }, 0]
        },
        reviewCount: 1
      }
    }
  ]);

  const row = aggRows[0];
  let nextScore = 0.0;
  if (row && row.reviewCount > 0 && seller.completedDealsCount > 0) {
    const raw = row.baseRating * Math.min(1.0, seller.completedDealsCount / 10);
    const clamped = Math.max(LIMITS.TRUST_SCORE_MIN, Math.min(LIMITS.TRUST_SCORE_MAX, raw));
    nextScore = Math.round(clamped * 10) / 10;
  }

  await User.updateOne({ _id: seller._id }, { $set: { trustScore: nextScore } });
  await getQueueProducer().enqueue(
    QUEUE_NAMES.SNAPSHOT_SYNC,
    'sync_seller_snapshot',
    { sellerId },
    { jobId: `snap:${sellerId}` }
  );

  return nextScore;
}

export function createTrustScoreWorker(): Worker<{ sellerId: string }> {
  return new Worker<{ sellerId: string }>(
    QUEUE_NAMES.TRUST_SCORE_RECALC,
    async (job: Job<{ sellerId: string }>) => {
      await processTrustScoreRecalcJob(job.data.sellerId);
    },
    {
      connection: createBullMqConnection(),
      concurrency: 5
    }
  );
}
