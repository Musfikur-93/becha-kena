import crypto from 'node:crypto';

import { ERROR_CODES, type DeleteAccountDto, type UpdateProfileDto } from '@becha-kena/shared';

import { withTransaction } from '../config/mongo.js';
import { getRedis } from '../config/redis.js';
import { QUEUE_NAMES, getQueueProducer } from '../jobs/queues.js';
import {
  ChatMessage,
  ChatThread,
  IdentityVerification,
  Listing,
  User
} from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import { hashPin } from '../utils/crypto.js';

import {
  toMeUserDto,
  toPublicProfileDto,
  type MeUserDto,
  type PublicProfileDto
} from './presenters/userPresenter.js';
import { revokeAllUserSessions } from './token.service.js';

export class UserService {
  async getMe(userId: string): Promise<MeUserDto> {
    const user = await User.findById(userId).select('+accountPinHash');
    if (!user || user.status !== 'active') {
      throw AppError.notFound('User account not found.');
    }
    return toMeUserDto(user);
  }

  async updateMe(
    userId: string,
    dto: UpdateProfileDto
  ): Promise<{ updated: true; snapshotSyncQueued: boolean }> {
    const user = await User.findById(userId);
    if (!user || user.status !== 'active') {
      throw AppError.notFound('User account not found.');
    }

    let profileVisualChanged = false;

    if (dto.displayName !== undefined) {
      user.sellerProfile.displayName = dto.displayName;
      profileVisualChanged = true;
    }
    if (dto.bio !== undefined) {
      user.sellerProfile.bio = dto.bio;
    }
    if (dto.businessName !== undefined) {
      user.sellerProfile.businessName = dto.businessName;
    }
    if (dto.avatarUrl !== undefined) {
      user.sellerProfile.avatarUrl = dto.avatarUrl;
      profileVisualChanged = true;
    }
    if (dto.manualLocation !== undefined) {
      user.manualLocation = {
        division: dto.manualLocation.division,
        district: dto.manualLocation.district,
        thana: dto.manualLocation.thana
      };
    }
    if (dto.location !== undefined) {
      user.location = {
        type: 'Point',
        coordinates: [dto.location.longitude, dto.location.latitude]
      };
    }
    if (dto.fcmToken !== undefined) {
      user.fcmToken = dto.fcmToken;
    }
    if (dto.notificationPrefs !== undefined) {
      user.notificationPrefs = {
        newMessage: dto.notificationPrefs.newMessage ?? user.notificationPrefs.newMessage,
        offerUpdates: dto.notificationPrefs.offerUpdates ?? user.notificationPrefs.offerUpdates,
        listingExpiry: dto.notificationPrefs.listingExpiry ?? user.notificationPrefs.listingExpiry,
        dealConfirmation:
          dto.notificationPrefs.dealConfirmation ?? user.notificationPrefs.dealConfirmation
      };
    }
    if (dto.accountPin !== undefined) {
      user.accountPinHash = await hashPin(dto.accountPin);
    }

    await user.save();

    let snapshotSyncQueued = false;
    if (profileVisualChanged && user.sellerProfile.isSellerVerified) {
      await getQueueProducer().enqueue(QUEUE_NAMES.SNAPSHOT_SYNC, 'sync-seller-snapshot', {
        sellerId: user._id.toString()
      });
      snapshotSyncQueued = true;
    }

    return {
      updated: true,
      snapshotSyncQueued
    };
  }

  async getPublicProfile(targetUserId: string): Promise<PublicProfileDto> {
    const user = await User.findById(targetUserId);
    if (!user || user.status !== 'active') {
      throw AppError.notFound('Seller profile not found.');
    }

    let verificationType = null;
    if (user.sellerProfile.isSellerVerified) {
      const kyc = await IdentityVerification.findOne({
        userId: user._id,
        status: 'verified',
        supersededAt: null
      })
        .sort({ verifiedAt: -1 })
        .select('verificationType')
        .lean();
      verificationType = kyc?.verificationType ?? null;
    }

    return toPublicProfileDto(user, verificationType);
  }

  async deleteMe(
    userId: string,
    _dto: DeleteAccountDto
  ): Promise<{ status: 'deleted'; deletedAt: string }> {
    const deletedAt = new Date();

    await withTransaction(async (session) => {
      const user = await User.findById(userId).session(session);
      if (!user || user.status === 'deleted') {
        throw AppError.notFound('User account not found.');
      }

      // 1. Soft-delete User
      user.status = 'deleted';
      user.deletedAt = deletedAt;
      user.activeListingCount = 0;
      user.fcmToken = null;
      await user.save({ session });

      // 2. Soft-delete all active/reserved/under_review/expired listings
      await Listing.updateMany(
        {
          sellerId: user._id,
          status: { $in: ['draft', 'active', 'under_review', 'reserved', 'expired'] }
        },
        {
          $set: {
            status: 'deleted',
            deletedAt
          }
        },
        { session }
      );

      // 3. Lock all open chat threads and insert a SYSTEM message
      const openThreads = await ChatThread.find({
        $or: [{ buyerId: user._id }, { sellerId: user._id }],
        isLocked: false
      })
        .select('_id')
        .session(session);

      if (openThreads.length > 0) {
        const threadIds = openThreads.map((t) => t._id);
        await ChatThread.updateMany(
          { _id: { $in: threadIds } },
          {
            $set: {
              isLocked: true,
              lockReason: 'USER_ACCOUNT_CLOSED'
            }
          },
          { session }
        );

        const sysMessages = threadIds.map((threadId) => ({
          threadId,
          clientMessageId: crypto.randomUUID(),
          senderId: user._id,
          type: 'SYSTEM' as const,
          body: 'This conversation has been closed because the account owner deleted their account.',
          moderationFlag: 'CLEAN' as const
        }));
        await ChatMessage.insertMany(sysMessages, { session });
      }
    });

    // Revoke active sessions and block future JWTs immediately
    const redis = getRedis();
    await redis.sadd('banned_users', userId);
    await redis.del(`seller_verified:${userId}`);
    await revokeAllUserSessions(userId);

    return {
      status: 'deleted',
      deletedAt: deletedAt.toISOString()
    };
  }
}

export const userService = new UserService();
export { ERROR_CODES };
