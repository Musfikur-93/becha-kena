import {
  ERROR_CODES,
  LIMITS,
  objectIdSchema,
  type ConfirmPurchaseDto,
  type MarkSoldDto,
  type SellerDashboardQueryDto
} from '@becha-kena/shared';
import { Types } from 'mongoose';
import { z } from 'zod';

import { withTransaction } from '../config/mongo.js';
import { getRedis } from '../config/redis.js';
import { QUEUE_NAMES, getQueueProducer } from '../jobs/queues.js';
import {
  ChatMessage,
  ChatThread,
  Listing,
  PhoneRevealLog,
  User
} from '../models/index.js';
import { AppError } from '../utils/AppError.js';

import { notificationService } from './notification.service.js';
import { getRealtimeEmitter } from './realtimeEmitter.js';

const dashboardCursorSchema = z.object({
  createdAt: z.string().datetime(),
  id: objectIdSchema
});

function decodeDashboardCursor(raw: string): { createdAt: Date; id: Types.ObjectId } {
  try {
    const parsed = dashboardCursorSchema.parse(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    );
    return { createdAt: new Date(parsed.createdAt), id: new Types.ObjectId(parsed.id) };
  } catch {
    throw AppError.badRequest('Invalid pagination cursor.', ERROR_CODES.VALIDATION_ERROR);
  }
}

export interface EligibleBuyerCandidate {
  buyerId: string;
  displayName: string;
  avatarUrl: string | null;
  interactionType: 'CHAT' | 'CHAT_AND_OFFER' | 'PHONE_REVEAL';
  lastInteractionAt: string;
  acceptedOfferAmount: number | null;
}

export class DealService {
  async getSellerDashboard(sellerId: string, query: SellerDashboardQueryDto) {
    const seller = await User.findById(sellerId).lean();
    if (!seller) {
      throw AppError.notFound('Seller account not found.');
    }

    const sellerObjId = new Types.ObjectId(sellerId);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const redis = getRedis();

    const [recentListings, totalPhoneReveals30d, activeChatThreads] = await Promise.all([
      Listing.find({
        sellerId: sellerObjId,
        status: { $ne: 'deleted' },
        $or: [{ createdAt: { $gte: thirtyDaysAgo } }, { updatedAt: { $gte: thirtyDaysAgo } }]
      })
        .select('_id viewsCount')
        .lean(),
      PhoneRevealLog.countDocuments({
        sellerId: sellerObjId,
        revealedAt: { $gte: thirtyDaysAgo }
      }),
      ChatThread.countDocuments({
        sellerId: sellerObjId,
        isLocked: false
      })
    ]);

    let totalViews30d = 0;
    if (recentListings.length > 0) {
      const viewKeys = recentListings.map((l) => `views:${l._id.toString()}`);
      const redisCounts = await redis.mget(...viewKeys);
      for (let i = 0; i < recentListings.length; i++) {
        const base = recentListings[i]?.viewsCount ?? 0;
        const rawBuffered = redisCounts[i];
        const buffered = rawBuffered ? Number.parseInt(rawBuffered, 10) || 0 : 0;
        totalViews30d += base + buffered;
      }
    }

    const filter: Record<string, unknown> = {
      sellerId: sellerObjId,
      status: query.tab
    };

    if (query.cursor) {
      const decoded = decodeDashboardCursor(query.cursor);
      filter['$or'] = [
        { createdAt: { $lt: decoded.createdAt } },
        { createdAt: decoded.createdAt, _id: { $lt: decoded.id } }
      ];
    }

    const rows = await Listing.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(query.limit + 1)
      .select('_id title price status coverImageUrl viewsCount expiresAt createdAt')
      .lean();

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;

    const pendingCounts =
      pageRows.length > 0
        ? await redis.mget(...pageRows.map((r) => `views:${r._id.toString()}`))
        : [];

    const listings = pageRows.map((row, idx) => {
      const rawBuffered = pendingCounts[idx];
      const buffered = rawBuffered ? Number.parseInt(rawBuffered, 10) || 0 : 0;
      return {
        _id: row._id.toString(),
        title: row.title,
        price: row.price,
        status: row.status,
        coverImageUrl: row.coverImageUrl,
        viewsCount: row.viewsCount + buffered,
        expiresAt: new Date(row.expiresAt).toISOString(),
        createdAt: new Date(row.createdAt).toISOString()
      };
    });

    let nextCursor: string | null = null;
    const last = hasMore ? pageRows.at(-1) : undefined;
    if (last) {
      nextCursor = Buffer.from(
        JSON.stringify({
          createdAt: new Date(last.createdAt).toISOString(),
          id: last._id.toString()
        }),
        'utf8'
      ).toString('base64url');
    }

    return {
      data: {
        quota: {
          activeListingCount: seller.activeListingCount,
          maxAllowed: LIMITS.LISTING_QUOTA,
          remainingSlots: Math.max(0, LIMITS.LISTING_QUOTA - seller.activeListingCount)
        },
        kpis: {
          totalViews30d,
          totalPhoneReveals30d,
          activeChatThreads,
          completedDealsCount: seller.completedDealsCount,
          trustScore: seller.trustScore
        },
        listings
      },
      meta: {
        nextCursor,
        hasMore
      }
    };
  }

  async getEligibleBuyers(
    sellerId: string,
    listingId: string
  ): Promise<{ candidates: EligibleBuyerCandidate[] }> {
    const listing = await Listing.findById(listingId).select('_id sellerId status').lean();
    if (!listing) {
      throw AppError.notFound('Listing not found.');
    }
    if (listing.sellerId.toString() !== sellerId) {
      throw AppError.forbidden('You do not own this listing.');
    }

    const [threads, revealAgg] = await Promise.all([
      ChatThread.find({
        listingId: listing._id,
        buyerId: { $ne: listing.sellerId }
      })
        .select('buyerId lastMessage updatedAt currentOffer')
        .lean(),
      PhoneRevealLog.aggregate<{ _id: Types.ObjectId; lastRevealedAt: Date }>([
        {
          $match: {
            listingId: listing._id,
            buyerId: { $ne: listing.sellerId }
          }
        },
        {
          $group: {
            _id: '$buyerId',
            lastRevealedAt: { $max: '$revealedAt' }
          }
        }
      ])
    ]);

    const threadMap = new Map(threads.map((t) => [t.buyerId.toString(), t]));
    const revealMap = new Map(revealAgg.map((r) => [r._id.toString(), r.lastRevealedAt]));
    const allBuyerIds = Array.from(new Set([...threadMap.keys(), ...revealMap.keys()]));

    if (allBuyerIds.length === 0) {
      return { candidates: [] };
    }

    const users = await User.find({
      _id: { $in: allBuyerIds.map((id) => new Types.ObjectId(id)) },
      status: { $nin: ['banned', 'deleted'] }
    })
      .select('_id sellerProfile.displayName sellerProfile.avatarUrl')
      .lean();

    const candidates: EligibleBuyerCandidate[] = users.map((u) => {
      const uid = u._id.toString();
      const thread = threadMap.get(uid);
      const revealAt = revealMap.get(uid);

      const chatTs = thread
        ? new Date(thread.lastMessage?.createdAt ?? thread.updatedAt).getTime()
        : 0;
      const revealTs = revealAt ? new Date(revealAt).getTime() : 0;
      const lastInteractionAt = new Date(Math.max(chatTs, revealTs)).toISOString();

      let interactionType: 'CHAT' | 'CHAT_AND_OFFER' | 'PHONE_REVEAL' = 'PHONE_REVEAL';
      if (thread) {
        interactionType = thread.currentOffer ? 'CHAT_AND_OFFER' : 'CHAT';
      }

      const acceptedOfferAmount =
        thread?.currentOffer?.status === 'accepted'
          ? (thread.currentOffer.agreedPrice ?? thread.currentOffer.amount)
          : null;

      return {
        buyerId: uid,
        displayName: u.sellerProfile?.displayName ?? 'Becha-Kena Buyer',
        avatarUrl: u.sellerProfile?.avatarUrl ?? null,
        interactionType,
        lastInteractionAt,
        acceptedOfferAmount
      };
    });

    candidates.sort(
      (a, b) => new Date(b.lastInteractionAt).getTime() - new Date(a.lastInteractionAt).getTime()
    );

    return { candidates };
  }

  async markSold(sellerId: string, listingId: string, dto: MarkSoldDto) {
    if (dto.buyerId === sellerId) {
      throw AppError.forbidden(
        'Seller cannot mark a listing as sold to themselves.',
        ERROR_CODES.SELF_INTERACTION_BLOCKED
      );
    }

    const listing = await Listing.findById(listingId);
    if (!listing) {
      throw AppError.notFound('Listing not found.');
    }
    if (listing.sellerId.toString() !== sellerId) {
      throw AppError.forbidden('You do not own this listing.');
    }
    if (listing.status === 'sold' || listing.status === 'deleted') {
      throw AppError.gone('This listing is already sold or deleted.');
    }
    if (!['active', 'reserved', 'under_review'].includes(listing.status)) {
      throw AppError.conflict(`Cannot mark listing sold from '${listing.status}' state.`);
    }

    const { candidates } = await this.getEligibleBuyers(sellerId, listingId);
    const eligibleSet = new Set(candidates.map((c) => c.buyerId));
    if (!eligibleSet.has(dto.buyerId)) {
      throw AppError.badRequest(
        'Selected buyer must have chatted or revealed the phone number for this listing.',
        ERROR_CODES.VALIDATION_ERROR,
        [
          {
            field: 'buyerId',
            code: ERROR_CODES.VALIDATION_ERROR,
            message: 'Buyer is not eligible for deal attribution.'
          }
        ]
      );
    }

    const now = new Date();
    const buyerObjId = new Types.ObjectId(dto.buyerId);

    interface MarkSoldTxResult {
      updatedListing: {
        _id: string;
        soldToBuyerId: string;
        soldAt: Date;
        title: string;
      };
      activeListingCount: number;
      lockedThreadIds: string[];
      supersededThreadIds: string[];
      otherBuyerIds: string[];
      systemMessages: Array<{ threadId: string; message: Record<string, unknown> }>;
    }

    const txResult = await withTransaction<MarkSoldTxResult>(async (session) => {
      const updated = await Listing.findOneAndUpdate(
        {
          _id: listing._id,
          sellerId: listing.sellerId,
          status: { $in: ['active', 'reserved', 'under_review'] }
        },
        {
          $set: {
            status: 'sold',
            soldToBuyerId: buyerObjId,
            soldPriceBDT: dto.finalPriceBDT ?? listing.price,
            soldAt: now
          },
          $inc: { __v: 1 }
        },
        { session, new: true }
      );

      if (!updated) {
        throw AppError.conflict('Listing state changed concurrently while marking as sold.');
      }

      const updatedSeller = await User.findOneAndUpdate(
        { _id: listing.sellerId, activeListingCount: { $gt: 0 } },
        { $inc: { activeListingCount: -1 } },
        { session, new: true }
      );

      const threads = await ChatThread.find({ listingId: listing._id })
        .select('_id buyerId isLocked currentOffer')
        .session(session);

      const unlockedIds = threads.filter((t) => !t.isLocked).map((t) => t._id);
      const supersededIds = threads
        .filter((t) => t.currentOffer?.status === 'pending')
        .map((t) => t._id);

      await ChatThread.updateMany(
        { listingId: listing._id },
        {
          $set: {
            isLocked: true,
            lockReason: 'ITEM_SOLD',
            'listingSnapshot.status': 'sold'
          }
        },
        { session }
      );

      if (supersededIds.length > 0) {
        await ChatThread.updateMany(
          { _id: { $in: supersededIds }, 'currentOffer.status': 'pending' },
          { $set: { 'currentOffer.status': 'superseded' } },
          { session }
        );
      }

      const systemMessages: Array<{ threadId: string; message: Record<string, unknown> }> = [];
      const sysBody = 'This listing is no longer available.';

      for (const tId of unlockedIds) {
        const clientMessageId = `system-sold-${tId.toString()}-${now.getTime()}`;
        const [sysMsg] = await ChatMessage.create(
          [
            {
              threadId: tId,
              clientMessageId,
              senderId: listing.sellerId,
              type: 'SYSTEM',
              body: sysBody,
              moderationFlag: 'CLEAN'
            }
          ],
          { session }
        );
        await ChatThread.updateOne(
          { _id: tId },
          {
            $set: {
              lastMessage: {
                body: sysBody,
                senderId: listing.sellerId,
                createdAt: now
              }
            }
          },
          { session }
        );
        if (sysMsg) {
          systemMessages.push({
            threadId: tId.toString(),
            message: {
              _id: sysMsg._id.toString(),
              threadId: tId.toString(),
              clientMessageId,
              senderId: listing.sellerId.toString(),
              type: 'SYSTEM',
              body: sysBody,
              moderationFlag: 'CLEAN',
              createdAt: sysMsg.createdAt.toISOString()
            }
          });
        }
      }

      const otherBuyerIds = Array.from(
        new Set(
          threads
            .map((t) => t.buyerId.toString())
            .filter((bid) => bid !== dto.buyerId && bid !== sellerId)
        )
      );

      return {
        updatedListing: {
          _id: updated._id.toString(),
          soldToBuyerId: dto.buyerId,
          soldAt: now,
          title: updated.title
        },
        activeListingCount: updatedSeller?.activeListingCount ?? 0,
        lockedThreadIds: unlockedIds.map((id) => id.toString()),
        supersededThreadIds: supersededIds.map((id) => id.toString()),
        otherBuyerIds,
        systemMessages
      };
    });

    const emitter = getRealtimeEmitter();

    await Promise.all([
      ...txResult.lockedThreadIds.map((tId) =>
        emitter.emitThreadLocked(tId, {
          threadId: tId,
          isLocked: true,
          lockReason: 'ITEM_SOLD'
        })
      ),
      ...txResult.systemMessages.map((sm) => emitter.emitNewMessage(sm.threadId, sm.message)),
      ...txResult.supersededThreadIds.map((tId) =>
        emitter.emitOfferUpdated(tId, {
          threadId: tId,
          currentOffer: { status: 'superseded' },
          listingStatus: 'sold'
        })
      ),
      notificationService.notify(dto.buyerId, 'CONFIRM_PURCHASE', {
        title: 'Confirm your purchase',
        body: `Did you purchase ${txResult.updatedListing.title}? Confirm purchase to rate seller.`,
        data: { listingId: txResult.updatedListing._id }
      }),
      ...txResult.otherBuyerIds.map((bid) =>
        notificationService.notify(
          bid,
          'LISTING_UNAVAILABLE',
          {
            title: 'Listing marked as sold',
            body: `${txResult.updatedListing.title} is no longer available.`,
            data: { listingId: txResult.updatedListing._id }
          },
          ['in_app', 'push']
        )
      )
    ]);

    return {
      _id: txResult.updatedListing._id,
      status: 'sold',
      soldToBuyerId: txResult.updatedListing.soldToBuyerId,
      soldAt: txResult.updatedListing.soldAt.toISOString(),
      activeListingCount: txResult.activeListingCount,
      buyerConfirmationSent: true
    };
  }

  async confirmPurchase(buyerId: string, listingId: string, dto: ConfirmPurchaseDto) {
    const listing = await Listing.findById(listingId);
    if (!listing) {
      throw AppError.notFound('Listing not found.');
    }
    if (listing.status !== 'sold') {
      throw AppError.conflict('Listing must be marked sold before purchase confirmation.');
    }
    if (!listing.soldToBuyerId || listing.soldToBuyerId.toString() !== buyerId) {
      throw AppError.forbidden('Only the selected buyer can confirm this purchase.');
    }
    if (listing.dealConfirmedByBuyer || listing.dealDisputedAt) {
      throw AppError.conflict(
        'Purchase decision has already been submitted for this listing.',
        ERROR_CODES.DUPLICATE_SUBMISSION
      );
    }

    const now = new Date();

    if (dto.confirmed) {
      await withTransaction(async (session) => {
        const updated = await Listing.findOneAndUpdate(
          {
            _id: listing._id,
            status: 'sold',
            soldToBuyerId: listing.soldToBuyerId,
            dealConfirmedByBuyer: false,
            dealDisputedAt: null
          },
          {
            $set: {
              dealConfirmedByBuyer: true,
              dealConfirmedAt: now
            }
          },
          { session, new: true }
        );

        if (!updated) {
          throw AppError.conflict(
            'Purchase confirmation was already recorded.',
            ERROR_CODES.DUPLICATE_SUBMISSION
          );
        }

        await User.updateOne(
          { _id: listing.sellerId },
          { $inc: { completedDealsCount: 1 } },
          { session }
        );
      });

      await getQueueProducer().enqueue(
        QUEUE_NAMES.TRUST_SCORE_RECALC,
        'recalc_trust_score',
        { sellerId: listing.sellerId.toString() },
        { jobId: `trust:${listing.sellerId.toString()}` }
      );

      const reviewWindowExpiresAt = new Date(
        now.getTime() + LIMITS.REVIEW_EDIT_HOURS * 60 * 60 * 1000
      );

      return {
        listingId: listing._id.toString(),
        dealConfirmedByBuyer: true,
        canSubmitReview: true,
        reviewWindowExpiresAt: reviewWindowExpiresAt.toISOString()
      };
    }

    const disputed = await Listing.findOneAndUpdate(
      {
        _id: listing._id,
        status: 'sold',
        soldToBuyerId: listing.soldToBuyerId,
        dealConfirmedByBuyer: false,
        dealDisputedAt: null
      },
      { $set: { dealDisputedAt: now } },
      { new: true }
    );

    if (!disputed) {
      throw AppError.conflict(
        'Purchase decision has already been recorded.',
        ERROR_CODES.DUPLICATE_SUBMISSION
      );
    }

    await notificationService.notify(listing.sellerId, 'CONFIRM_PURCHASE', {
      title: 'Purchase confirmation disputed',
      body: `The selected buyer indicated they did not complete the purchase for ${listing.title}.`,
      data: { listingId: listing._id.toString(), confirmed: false }
    });

    return {
      listingId: listing._id.toString(),
      dealConfirmedByBuyer: false,
      canSubmitReview: false,
      reviewWindowExpiresAt: null
    };
  }
}

export const dealService = new DealService();
