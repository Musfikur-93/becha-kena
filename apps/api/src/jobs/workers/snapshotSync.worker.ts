import { Types } from 'mongoose';

import { Listing, User } from '../../models/index.js';

export interface SnapshotSyncJobData {
  sellerId: string;
}

/**
 * Synchronizes embedded `sellerSnapshot` across active/reserved/under_review listings
 * when a seller updates profile info, trust score, or KYC status (architecture.md §4.2, §5.6).
 */
export async function processSnapshotSyncJob(sellerId: string): Promise<number> {
  const seller = await User.findById(sellerId)
    .select('sellerProfile trustScore status')
    .lean();

  if (!seller) {
    return 0;
  }

  const res = await Listing.updateMany(
    {
      sellerId: new Types.ObjectId(sellerId),
      status: { $in: ['active', 'reserved', 'under_review'] }
    },
    {
      $set: {
        'sellerSnapshot.displayName':
          seller.sellerProfile?.displayName ?? 'Verified Seller',
        'sellerSnapshot.isSellerVerified':
          seller.status === 'active' && Boolean(seller.sellerProfile?.isSellerVerified),
        'sellerSnapshot.trustScore': seller.trustScore,
        'sellerSnapshot.avatarUrl': seller.sellerProfile?.avatarUrl ?? null
      }
    }
  );

  return res.modifiedCount;
}
