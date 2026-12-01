import {
  ERROR_CODES,
  LIMITS,
  objectIdSchema,
  type CreateReviewDto,
  type ListReviewsQueryDto,
  type UpdateReviewDto
} from '@becha-kena/shared';
import { Types } from 'mongoose';
import { z } from 'zod';

import { QUEUE_NAMES, getQueueProducer } from '../jobs/queues.js';
import { ChatMessage, ChatThread, Listing, Review, User } from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import { hardBlock } from '../utils/chatSafety.js';

const reviewCursorSchema = z.object({
  createdAt: z.string().datetime(),
  id: objectIdSchema
});

function formatAbbreviatedName(fullName: string | undefined): string {
  const cleaned = (fullName ?? 'Verified Buyer').trim();
  if (!cleaned) return 'Verified Buyer';
  const parts = cleaned.split(/\s+/);
  const first = parts[0] ?? 'Buyer';
  const last = parts.at(-1);
  if (parts.length === 1 || !last) return first;
  return `${first} ${last.charAt(0).toUpperCase()}.`;
}

function isMongoDuplicateError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

export class ReviewService {
  async createReview(reviewerId: string, listingId: string, dto: CreateReviewDto) {
    const listing = await Listing.findById(listingId).lean();
    if (!listing) {
      throw AppError.notFound('Listing not found.');
    }

    if (listing.sellerId.toString() === reviewerId) {
      throw AppError.forbidden(
        'Sellers cannot review their own listing.',
        ERROR_CODES.SELF_INTERACTION_BLOCKED
      );
    }

    if (listing.status !== 'sold' || listing.soldToBuyerId?.toString() !== reviewerId) {
      throw AppError.forbidden('Only the designated buyer of a sold listing can submit a review.');
    }

    // Unlock verification (PRD FR-MOD-01 + B16):
    // dealConfirmedByBuyer === true OR accepted offer on thread OR >= 3 two-way chat messages
    let isUnlocked = listing.dealConfirmedByBuyer === true;

    if (!isUnlocked) {
      const thread = await ChatThread.findOne({
        listingId: listing._id,
        buyerId: new Types.ObjectId(reviewerId)
      })
        .select('_id currentOffer')
        .lean();

      if (thread?.currentOffer?.status === 'accepted') {
        isUnlocked = true;
      } else if (thread) {
        const [buyerMsgCount, sellerMsgCount] = await Promise.all([
          ChatMessage.countDocuments({
            threadId: thread._id,
            senderId: new Types.ObjectId(reviewerId),
            type: { $in: ['TEXT', 'IMAGE', 'OFFER'] }
          }),
          ChatMessage.countDocuments({
            threadId: thread._id,
            senderId: listing.sellerId,
            type: { $in: ['TEXT', 'IMAGE', 'OFFER'] }
          })
        ]);
        if (buyerMsgCount >= 3 && sellerMsgCount >= 3) {
          isUnlocked = true;
        }
      }
    }

    if (!isUnlocked) {
      throw AppError.forbidden(
        'Deal confirmation, an accepted formal offer, or at least 3 two-way chat messages is required before reviewing.'
      );
    }

    const blockResult = hardBlock(dto.comment);
    if (blockResult.blocked) {
      throw AppError.badRequest(
        'Review comment contains prohibited language or external links.',
        ERROR_CODES.PROHIBITED_CONTENT_DETECTED,
        [
          {
            field: 'comment',
            code: ERROR_CODES.PROHIBITED_CONTENT_DETECTED,
            message: 'Prohibited content detected in review.'
          }
        ]
      );
    }

    const existing = await Review.findOne({
      listingId: listing._id,
      reviewerId: new Types.ObjectId(reviewerId)
    }).lean();
    if (existing) {
      throw AppError.conflict(
        'You have already reviewed this purchase.',
        ERROR_CODES.DUPLICATE_SUBMISSION
      );
    }

    const now = new Date();
    const editableUntil = new Date(now.getTime() + LIMITS.REVIEW_EDIT_HOURS * 60 * 60 * 1000);

    let review;
    try {
      review = await Review.create({
        listingId: listing._id,
        reviewerId: new Types.ObjectId(reviewerId),
        revieweeId: listing.sellerId,
        rating: dto.rating,
        comment: dto.comment,
        dealConfirmedByBuyer: Boolean(listing.dealConfirmedByBuyer),
        editableUntil
      });
    } catch (err) {
      if (isMongoDuplicateError(err)) {
        throw AppError.conflict(
          'You have already reviewed this purchase.',
          ERROR_CODES.DUPLICATE_SUBMISSION
        );
      }
      throw err;
    }

    const sellerIdStr = listing.sellerId.toString();
    await getQueueProducer().enqueue(
      QUEUE_NAMES.TRUST_SCORE_RECALC,
      'recalc_trust_score',
      { sellerId: sellerIdStr },
      { jobId: `trust:${sellerIdStr}` }
    );

    return {
      _id: review._id.toString(),
      listingId: review.listingId.toString(),
      reviewerId: review.reviewerId.toString(),
      revieweeId: review.revieweeId.toString(),
      rating: review.rating,
      comment: review.comment,
      editableUntil: review.editableUntil.toISOString(),
      createdAt: review.createdAt.toISOString()
    };
  }

  async updateReview(reviewerId: string, reviewId: string, dto: UpdateReviewDto) {
    if (dto.rating === undefined && dto.comment === undefined) {
      throw AppError.badRequest(
        'At least one of rating or comment must be provided.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const review = await Review.findById(reviewId);
    if (!review) {
      throw AppError.notFound('Review not found.');
    }
    if (review.reviewerId.toString() !== reviewerId) {
      throw AppError.forbidden('You can only edit your own review.');
    }

    if (Date.now() > new Date(review.editableUntil).getTime()) {
      throw AppError.forbidden(
        'Reviews are permanently locked 48 hours after submission.',
        ERROR_CODES.REVIEW_WINDOW_LOCKED
      );
    }

    if (dto.comment !== undefined) {
      const blockResult = hardBlock(dto.comment);
      if (blockResult.blocked) {
        throw AppError.badRequest(
          'Review comment contains prohibited language or external links.',
          ERROR_CODES.PROHIBITED_CONTENT_DETECTED
        );
      }
      review.comment = dto.comment;
    }
    if (dto.rating !== undefined) {
      review.rating = dto.rating;
    }

    await review.save();

    const sellerIdStr = review.revieweeId.toString();
    await getQueueProducer().enqueue(
      QUEUE_NAMES.TRUST_SCORE_RECALC,
      'recalc_trust_score',
      { sellerId: sellerIdStr },
      { jobId: `trust:${sellerIdStr}` }
    );

    return {
      _id: review._id.toString(),
      rating: review.rating,
      comment: review.comment,
      editableUntil: review.editableUntil.toISOString(),
      updatedAt: review.updatedAt.toISOString()
    };
  }

  async listSellerReviews(sellerId: string, query: ListReviewsQueryDto) {
    const exists = await User.exists({ _id: sellerId });
    if (!exists) {
      throw AppError.notFound('Seller not found.');
    }

    const filter: Record<string, unknown> = { revieweeId: new Types.ObjectId(sellerId) };

    if (query.cursor) {
      let decoded: { createdAt: Date; id: Types.ObjectId };
      try {
        const parsed = reviewCursorSchema.parse(
          JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'))
        );
        decoded = { createdAt: new Date(parsed.createdAt), id: new Types.ObjectId(parsed.id) };
      } catch {
        throw AppError.badRequest('Invalid pagination cursor.', ERROR_CODES.VALIDATION_ERROR);
      }
      filter['$or'] = [
        { createdAt: { $lt: decoded.createdAt } },
        { createdAt: decoded.createdAt, _id: { $lt: decoded.id } }
      ];
    }

    const rows = await Review.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(query.limit + 1)
      .lean();

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;

    const reviewerIds = Array.from(new Set(pageRows.map((r) => r.reviewerId.toString())));
    const reviewers =
      reviewerIds.length > 0
        ? await User.find({ _id: { $in: reviewerIds.map((id) => new Types.ObjectId(id)) } })
            .select('_id sellerProfile.displayName')
            .lean()
        : [];
    const nameMap = new Map(
      reviewers.map((u) => [u._id.toString(), formatAbbreviatedName(u.sellerProfile?.displayName)])
    );

    const data = pageRows.map((r) => ({
      _id: r._id.toString(),
      listingId: r.listingId.toString(),
      rating: r.rating,
      comment: r.comment,
      reviewerDisplayName: nameMap.get(r.reviewerId.toString()) ?? 'Verified Buyer',
      createdAt: new Date(r.createdAt).toISOString()
    }));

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
      data,
      meta: { nextCursor, hasMore }
    };
  }
}

export const reviewService = new ReviewService();
