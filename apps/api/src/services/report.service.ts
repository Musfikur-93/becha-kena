import { ERROR_CODES, type CreateReportDto } from '@becha-kena/shared';
import { Types } from 'mongoose';

import {
  ChatMessage,
  ChatThread,
  Listing,
  Notification,
  Report,
  User
} from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { maskPhoneNumber } from '../utils/phoneMask.js';

function isMongoDuplicateError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

export class ReportService {
  async createReport(reporterId: string, dto: CreateReportDto) {
    const reporterObjId = new Types.ObjectId(reporterId);
    const targetObjId = new Types.ObjectId(dto.targetId);

    const existing = await Report.findOne({
      reporterId: reporterObjId,
      targetId: targetObjId
    }).lean();
    if (existing) {
      throw AppError.conflict(
        'You have already submitted a report for this target.',
        ERROR_CODES.DUPLICATE_SUBMISSION
      );
    }

    let evidenceSnapshot: Record<string, unknown>;

    if (dto.targetType === 'LISTING') {
      const listing = await Listing.findById(targetObjId).lean();
      if (!listing || listing.status === 'deleted') {
        throw AppError.notFound('Reported listing not found.');
      }
      if (listing.sellerId.toString() === reporterId) {
        throw AppError.forbidden(
          'You cannot report your own listing.',
          ERROR_CODES.SELF_INTERACTION_BLOCKED
        );
      }

      evidenceSnapshot = {
        targetType: 'LISTING',
        _id: listing._id.toString(),
        sellerId: listing.sellerId.toString(),
        categoryId: listing.categoryId.toString(),
        title: listing.title,
        description: listing.description,
        condition: listing.condition,
        price: listing.price,
        maskedPhone: maskPhoneNumber(listing.contactPhone),
        address: listing.address,
        coverImageUrl: listing.coverImageUrl,
        images: listing.images.map((img) => ({
          cdnUrl: img.cdnUrl,
          r2Key: img.r2Key,
          sortOrder: img.sortOrder
        })),
        sellerSnapshot: listing.sellerSnapshot,
        status: listing.status,
        capturedAt: new Date().toISOString()
      };
    } else if (dto.targetType === 'USER') {
      if (dto.targetId === reporterId) {
        throw AppError.forbidden(
          'You cannot report your own account.',
          ERROR_CODES.SELF_INTERACTION_BLOCKED
        );
      }

      const targetUser = await User.findById(targetObjId)
        .select('status trustScore completedDealsCount sellerProfile createdAt')
        .lean();
      if (!targetUser || targetUser.status === 'deleted') {
        throw AppError.notFound('Reported user not found.');
      }

      const activeListings = await Listing.find({
        sellerId: targetUser._id,
        status: { $in: ['active', 'reserved', 'under_review'] }
      })
        .select('_id title status price')
        .lean();

      evidenceSnapshot = {
        targetType: 'USER',
        _id: targetUser._id.toString(),
        status: targetUser.status,
        trustScore: targetUser.trustScore,
        completedDealsCount: targetUser.completedDealsCount,
        sellerProfile: {
          displayName: targetUser.sellerProfile?.displayName ?? null,
          bio: targetUser.sellerProfile?.bio ?? null,
          isSellerVerified: targetUser.sellerProfile?.isSellerVerified ?? false,
          kycStatus: targetUser.sellerProfile?.kycStatus ?? 'pending',
          avatarUrl: targetUser.sellerProfile?.avatarUrl ?? null
        },
        activeListingIds: activeListings.map((l) => l._id.toString()),
        memberSince: new Date(targetUser.createdAt).toISOString(),
        capturedAt: new Date().toISOString()
      };
    } else {
      // targetType === 'MESSAGE'
      const message = await ChatMessage.findById(targetObjId).lean();
      if (!message || message.deletedAt) {
        throw AppError.notFound('Reported message not found.');
      }
      if (message.senderId.toString() === reporterId) {
        throw AppError.forbidden(
          'You cannot report your own message.',
          ERROR_CODES.SELF_INTERACTION_BLOCKED
        );
      }

      const thread = await ChatThread.findById(message.threadId).lean();
      if (!thread) {
        throw AppError.notFound('Parent chat thread not found.');
      }

      const isParticipant =
        thread.buyerId.toString() === reporterId || thread.sellerId.toString() === reporterId;
      if (!isParticipant) {
        throw AppError.forbidden(
          'Only participants in the chat thread may report messages in it.'
        );
      }

      const recentMessages = await ChatMessage.find({
        threadId: thread._id,
        deletedAt: null
      })
        .sort({ createdAt: -1, _id: -1 })
        .limit(10)
        .select('_id senderId type body mediaUrl offerAmount moderationFlag createdAt')
        .lean();

      evidenceSnapshot = {
        targetType: 'MESSAGE',
        threadId: thread._id.toString(),
        threadMeta: {
          listingId: thread.listingId.toString(),
          buyerId: thread.buyerId.toString(),
          sellerId: thread.sellerId.toString(),
          listingSnapshot: thread.listingSnapshot,
          isLocked: thread.isLocked
        },
        reportedMessage: {
          _id: message._id.toString(),
          senderId: message.senderId.toString(),
          type: message.type,
          body: message.body,
          mediaUrl: message.mediaUrl ?? null,
          offerAmount: message.offerAmount ?? null,
          moderationFlag: message.moderationFlag,
          createdAt: new Date(message.createdAt).toISOString()
        },
        messages: recentMessages.map((m) => ({
          _id: m._id.toString(),
          senderId: m.senderId.toString(),
          type: m.type,
          body: m.body,
          moderationFlag: m.moderationFlag,
          createdAt: new Date(m.createdAt).toISOString()
        })),
        capturedAt: new Date().toISOString()
      };
    }

    const now = new Date();
    const evidenceExpiresAt = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

    let report;
    try {
      report = await Report.create({
        reporterId: reporterObjId,
        targetType: dto.targetType,
        targetId: targetObjId,
        reason: dto.reason,
        description: dto.description,
        evidenceSnapshot,
        evidenceExpiresAt,
        status: 'open'
      });
    } catch (err) {
      if (isMongoDuplicateError(err)) {
        throw AppError.conflict(
          'You have already submitted a report for this target.',
          ERROR_CODES.DUPLICATE_SUBMISSION
        );
      }
      throw err;
    }

    // Auto-escalation: >= 3 open reports from distinct users on a listing within 24h
    if (dto.targetType === 'LISTING') {
      const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const distinctReporters = await Report.distinct('reporterId', {
        targetType: 'LISTING',
        targetId: targetObjId,
        status: { $in: ['open', 'investigating'] },
        createdAt: { $gte: twentyFourHoursAgo }
      });

      if (distinctReporters.length >= 3) {
        const escalated = await Listing.findOneAndUpdate(
          { _id: targetObjId, status: 'active' },
          {
            $set: {
              status: 'under_review',
              moderationEscalatedAt: now
            }
          },
          { new: true }
        );

        if (escalated) {
          logger.warn(
            {
              listingId: targetObjId.toString(),
              distinctReports24h: distinctReporters.length
            },
            'Auto-escalated listing to under_review after >=3 distinct reports in 24h'
          );

          const moderators = await User.find({
            role: { $in: ['MODERATOR', 'COMPLIANCE_OFFICER', 'ADMIN_LEAD'] },
            status: 'active'
          })
            .select('_id')
            .lean();

          if (moderators.length > 0) {
            await Notification.insertMany(
              moderators.map((mod) => ({
                userId: mod._id,
                type: 'LISTING_REVIEW_ESCALATED',
                title: 'Listing auto-escalated by user reports',
                body: `Listing "${escalated.title}" received ${distinctReporters.length} distinct reports in 24h and moved to under_review.`,
                data: { listingId: targetObjId.toString(), reportCount24h: distinctReporters.length }
              }))
            );
          }
        }
      }
    }

    return {
      reportId: report._id.toString(),
      status: report.status,
      evidenceSnapshotCaptured: true,
      createdAt: report.createdAt.toISOString()
    };
  }
}

export const reportService = new ReportService();
