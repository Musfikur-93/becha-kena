import crypto from 'node:crypto';

import {
  ERROR_CODES,
  LIMITS,
  hasRoleAtLeast,
  objectIdSchema,
  type AdminAppealDecisionDto,
  type AdminBanUserDto,
  type AdminKycDecisionDto,
  type AdminListingModerationDecisionDto,
  type AdminReportActionDto,
  type AdminReportsQueryDto,
  type AdminUpdateCategoryDto,
  type AdminWarrantExportDto,
  type UserRole
} from '@becha-kena/shared';
import archiver from 'archiver';
import zipEncrypted from 'archiver-zip-encrypted';
import { Types } from 'mongoose';
import { z } from 'zod';

import { getStorage } from '../adapters/storage/index.js';
import { config } from '../config/env.js';
import { withTransaction } from '../config/mongo.js';
import { getRedis } from '../config/redis.js';
import { QUEUE_NAMES, getQueueProducer } from '../jobs/queues.js';
import {
  AdminAuditLog,
  BanAppeal,
  Category,
  ChatMessage,
  ChatThread,
  IdentityVerification,
  Listing,
  ListingImage,
  Notification,
  PhoneRevealLog,
  Report,
  User,
  type IListingImageEmbedded
} from '../models/index.js';
import { identityVerificationRepository } from '../repositories/index.js';
import { AppError } from '../utils/AppError.js';
import { decryptAesGcm, randomToken } from '../utils/crypto.js';
import { maskPhoneNumber } from '../utils/phoneMask.js';
import { buildWarrantKey } from '../utils/storageKeys.js';

import { auditService } from './audit.service.js';
import { categoryService } from './category.service.js';
import { listingService } from './listing.service.js';
import { getRealtimeEmitter } from './realtimeEmitter.js';
import { revokeAllUserSessions } from './token.service.js';

let zipEncryptedRegistered = false;
function ensureZipEncryptedFormat(): void {
  if (!zipEncryptedRegistered) {
    try {
      archiver.registerFormat('zip-encrypted', zipEncrypted as never);
    } catch {
      // Already registered in current process
    }
    zipEncryptedRegistered = true;
  }
}

export interface AdminRequestContext {
  adminId: string;
  adminRole: UserRole;
  ipAddress?: string;
  userAgent?: string | null;
}

const adminCursorSchema = z.object({
  createdAt: z.string().datetime(),
  id: objectIdSchema
});

function decodeAdminCursor(raw: string): { createdAt: Date; id: Types.ObjectId } {
  try {
    const parsed = adminCursorSchema.parse(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    );
    return { createdAt: new Date(parsed.createdAt), id: new Types.ObjectId(parsed.id) };
  } catch {
    throw AppError.badRequest('Invalid pagination cursor.', ERROR_CODES.VALIDATION_ERROR);
  }
}

export class AdminService {
  async getKycQueue(ctx: AdminRequestContext) {
    const storage = getStorage();
    const records = await IdentityVerification.find({ status: 'manual_review' })
      .select('+storageKeys')
      .sort({ submittedAt: 1 })
      .limit(50)
      .lean();

    const nowMs = Date.now();
    const data = await Promise.all(
      records.map(async (rec) => {
        const [frontUrl, backUrl, selfieUrl] = await Promise.all([
          storage.presignGet(config.R2_PRIVATE_BUCKET, rec.storageKeys.frontKey, 900, {
            noStore: true
          }),
          storage.presignGet(config.R2_PRIVATE_BUCKET, rec.storageKeys.backKey, 900, {
            noStore: true
          }),
          storage.presignGet(config.R2_PRIVATE_BUCKET, rec.storageKeys.selfieKey, 900, {
            noStore: true
          })
        ]);

        const ageMinutes = Math.max(
          0,
          Math.floor((nowMs - new Date(rec.submittedAt).getTime()) / 60_000)
        );

        return {
          _id: rec._id.toString(),
          userId: rec.userId.toString(),
          verificationType: rec.verificationType,
          guardianName: rec.guardianName ?? null,
          guardianRelationship: rec.guardianRelationship ?? null,
          status: rec.status,
          livenessScore: rec.livenessScore,
          reviewNote: rec.reviewNote ?? null,
          ageMinutes,
          submittedAt: new Date(rec.submittedAt).toISOString(),
          signedUrls: {
            frontUrl,
            backUrl,
            selfieUrl
          }
        };
      })
    );

    const firstTarget = records[0]?._id ?? new Types.ObjectId(ctx.adminId);
    await auditService.log({
      adminId: ctx.adminId,
      action: 'ADMIN_KYC_VIEW',
      targetType: 'KYC',
      targetId: firstTarget,
      details: {
        count: data.length,
        viewedVerificationIds: data.map((d) => d._id)
      },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent
    });

    return data;
  }

  async decideKyc(
    ctx: AdminRequestContext,
    verificationId: string,
    dto: AdminKycDecisionDto
  ) {
    const verification = await IdentityVerification.findById(verificationId).select(
      '+canonicalNidHash +guardianCanonicalNidHash'
    );
    if (!verification) {
      throw AppError.notFound('Identity verification record not found.');
    }
    if (verification.status !== 'manual_review') {
      throw AppError.conflict(
        `Verification is already '${verification.status}' and cannot be re-decided.`
      );
    }

    const now = new Date();
    const adminObjId = new Types.ObjectId(ctx.adminId);
    const userIdStr = verification.userId.toString();

    if (dto.decision === 'APPROVE') {
      await withTransaction(async (session) => {
        if (
          verification.verificationType === 'ADULT_SELF' &&
          !verification.canonicalNidHash.startsWith('pending_')
        ) {
          const dupAdult = await IdentityVerification.findOne({
            canonicalNidHash: verification.canonicalNidHash,
            verificationType: 'ADULT_SELF',
            status: 'verified',
            userId: { $ne: verification.userId }
          })
            .session(session)
            .lean();
          if (dupAdult) {
            throw AppError.conflict(
              'Canonical NID is already bound to another verified adult account.',
              ERROR_CODES.NID_ALREADY_REGISTERED
            );
          }

          // Supersede any prior minor guardian verification if upgrading
          await IdentityVerification.updateMany(
            {
              userId: verification.userId,
              verificationType: 'MINOR_GUARDIAN',
              status: 'verified',
              supersededAt: null
            },
            {
              $set: {
                supersededAt: now,
                reviewNote: 'Detached upon manual approval of ADULT_SELF verification.'
              }
            },
            { session }
          );
        } else if (
          verification.verificationType === 'MINOR_GUARDIAN' &&
          verification.guardianCanonicalNidHash
        ) {
          const activeMinors =
            await identityVerificationRepository.countActiveMinorsByGuardianHash(
              verification.guardianCanonicalNidHash
            );
          if (activeMinors >= LIMITS.MAX_MINORS_PER_GUARDIAN) {
            throw AppError.unprocessable(
              'Guardian NID has already reached the maximum of 2 active minor accounts.',
              ERROR_CODES.GUARDIAN_MINOR_LIMIT_REACHED
            );
          }
        }

        verification.status = 'verified';
        verification.verifiedAt = now;
        verification.reviewedByAdminId = adminObjId;
        verification.reviewNote = dto.reviewNote;
        verification.rejectionReason = null;
        await verification.save({ session });

        await User.updateOne(
          { _id: verification.userId },
          {
            $set: {
              'sellerProfile.kycStatus': 'verified',
              'sellerProfile.isSellerVerified': true,
              'sellerProfile.verifiedAt': now
            }
          },
          { session }
        );
      });

      await getRedis().del(`seller_verified:${userIdStr}`);
      await Promise.all([
        getQueueProducer().enqueue(QUEUE_NAMES.KYC_NOTIFICATION, 'kyc-status-notify', {
          userId: userIdStr,
          type: 'KYC_APPROVED',
          verificationId
        }),
        getQueueProducer().enqueue(QUEUE_NAMES.SNAPSHOT_SYNC, 'sync-seller-snapshot', {
          sellerId: userIdStr
        })
      ]);

      const auditLog = await auditService.log({
        adminId: ctx.adminId,
        action: 'KYC_MANUAL_APPROVE',
        targetType: 'KYC',
        targetId: verification._id,
        details: { userId: userIdStr, reviewNote: dto.reviewNote },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent
      });

      return {
        verificationId: verification._id.toString(),
        status: 'verified',
        auditLogId: auditLog._id.toString()
      };
    }

    // REJECT
    await withTransaction(async (session) => {
      verification.status = 'rejected';
      verification.reviewedByAdminId = adminObjId;
      verification.reviewNote = dto.reviewNote;
      verification.rejectionReason = dto.rejectionReason ?? 'MANUAL_REVIEW_REJECTED';
      await verification.save({ session });

      const otherVerified = await IdentityVerification.findOne({
        userId: verification.userId,
        _id: { $ne: verification._id },
        status: 'verified',
        supersededAt: null
      })
        .session(session)
        .lean();

      if (!otherVerified) {
        await User.updateOne(
          { _id: verification.userId },
          {
            $set: {
              'sellerProfile.kycStatus': 'rejected',
              'sellerProfile.isSellerVerified': false
            }
          },
          { session }
        );
      }
    });

    await getRedis().del(`seller_verified:${userIdStr}`);
    await getQueueProducer().enqueue(QUEUE_NAMES.KYC_NOTIFICATION, 'kyc-status-notify', {
      userId: userIdStr,
      type: 'KYC_REJECTED',
      verificationId,
      rejectionReason: verification.rejectionReason
    });

    const auditLog = await auditService.log({
      adminId: ctx.adminId,
      action: 'KYC_MANUAL_REJECT',
      targetType: 'KYC',
      targetId: verification._id,
      details: {
        userId: userIdStr,
        reviewNote: dto.reviewNote,
        rejectionReason: verification.rejectionReason
      },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent
    });

    return {
      verificationId: verification._id.toString(),
      status: 'rejected',
      auditLogId: auditLog._id.toString()
    };
  }

  async listReports(ctx: AdminRequestContext, query: AdminReportsQueryDto) {
    const filter: Record<string, unknown> = {};
    if (query.status) {
      filter['status'] = query.status;
    }

    if (query.cursor) {
      const decoded = decodeAdminCursor(query.cursor);
      filter['$or'] = [
        { createdAt: { $gt: decoded.createdAt } },
        { createdAt: decoded.createdAt, _id: { $gt: decoded.id } }
      ];
    }

    const [rows, escalatedRaw] = await Promise.all([
      Report.find(filter)
        .sort({ createdAt: 1, _id: 1 })
        .limit(query.limit + 1)
        .lean(),
      Listing.find({
        status: 'under_review',
        moderationEscalatedAt: { $ne: null }
      })
        .sort({ moderationEscalatedAt: 1 })
        .limit(50)
        .lean()
    ]);

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;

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

    const reports = pageRows.map((r) => ({
      _id: r._id.toString(),
      reporterId: r.reporterId.toString(),
      targetType: r.targetType,
      targetId: r.targetId.toString(),
      reason: r.reason,
      description: r.description,
      evidenceSnapshot: r.evidenceSnapshot ?? null,
      status: r.status,
      assignedAdminId: r.assignedAdminId ? r.assignedAdminId.toString() : null,
      resolutionNote: r.resolutionNote ?? null,
      createdAt: new Date(r.createdAt).toISOString()
    }));

    const escalatedListings = escalatedRaw.map((l) => ({
      _id: l._id.toString(),
      sellerId: l.sellerId.toString(),
      categoryId: l.categoryId.toString(),
      title: l.title,
      price: l.price,
      condition: l.condition,
      maskedPhone: maskPhoneNumber(l.contactPhone),
      coverImageUrl: l.coverImageUrl,
      pendingRevision: l.pendingRevision ?? null,
      moderationEscalatedAt: l.moderationEscalatedAt
        ? new Date(l.moderationEscalatedAt).toISOString()
        : null,
      createdAt: new Date(l.createdAt).toISOString()
    }));

    await auditService.log({
      adminId: ctx.adminId,
      action: 'ADMIN_REPORT_VIEW',
      targetType: 'REPORT',
      targetId: pageRows[0]?._id ?? new Types.ObjectId(ctx.adminId),
      details: {
        statusFilter: query.status ?? 'all',
        reportCount: reports.length,
        escalatedListingsCount: escalatedListings.length
      },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent
    });

    return {
      reports,
      escalatedListings,
      meta: { nextCursor, hasMore }
    };
  }

  async resolveReport(
    ctx: AdminRequestContext,
    reportId: string,
    dto: AdminReportActionDto
  ) {
    // PRD §2.1-B Least-Privilege Matrix enforcement per action
    if (
      (dto.actionTaken === 'REMOVE_LISTING' ||
        dto.actionTaken === 'REMOVE_LISTING_AND_WARN_USER') &&
      ctx.adminRole === 'COMPLIANCE_OFFICER'
    ) {
      throw AppError.forbidden(
        'KYC Compliance Officers do not have permission to force-remove listings (PRD §2.1-B).'
      );
    }

    if (dto.actionTaken === 'SUSPEND_USER' && ctx.adminRole === 'MODERATOR') {
      throw AppError.forbidden(
        'Content Moderators cannot suspend user accounts; escalate to Compliance or Admin Lead.'
      );
    }

    const report = await Report.findById(reportId);
    if (!report) {
      throw AppError.notFound('Report not found.');
    }

    let resolvedListingId: string | null = null;
    let resolvedTargetUserId: string | null = null;

    if (report.targetType === 'LISTING') {
      resolvedListingId = report.targetId.toString();
      const l = await Listing.findById(report.targetId).select('sellerId').lean();
      resolvedTargetUserId = l?.sellerId.toString() ?? null;
    } else if (report.targetType === 'USER') {
      resolvedTargetUserId = report.targetId.toString();
    } else {
      const msg = await ChatMessage.findById(report.targetId).select('senderId threadId').lean();
      if (msg) {
        resolvedTargetUserId = msg.senderId.toString();
        const th = await ChatThread.findById(msg.threadId).select('listingId').lean();
        resolvedListingId = th?.listingId.toString() ?? null;
      }
    }

    if (
      dto.actionTaken === 'REMOVE_LISTING' ||
      dto.actionTaken === 'REMOVE_LISTING_AND_WARN_USER'
    ) {
      if (!resolvedListingId) {
        throw AppError.badRequest(
          'Cannot execute REMOVE_LISTING because this report is not linked to a listing.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }

      const targetListing = await Listing.findById(resolvedListingId).select('sellerId status').lean();
      if (targetListing && targetListing.status !== 'deleted') {
        await listingService.remove(targetListing.sellerId.toString(), resolvedListingId, {
          lockReason: 'LISTING_REMOVED_BY_MODERATOR',
          bypassOwnerCheck: true
        });
        await auditService.log({
          adminId: ctx.adminId,
          action: 'LISTING_TAKEDOWN',
          targetType: 'LISTING',
          targetId: resolvedListingId,
          details: { reportId, resolutionNote: dto.resolutionNote },
          ipAddress: ctx.ipAddress,
          userAgent: ctx.userAgent
        });
      }
    }

    if (
      (dto.actionTaken === 'WARN_USER' ||
        dto.actionTaken === 'REMOVE_LISTING_AND_WARN_USER') &&
      resolvedTargetUserId
    ) {
      await Notification.create({
        userId: new Types.ObjectId(resolvedTargetUserId),
        type: 'ACCOUNT_STATUS',
        title: 'Trust & Safety Policy Warning',
        body: dto.resolutionNote,
        data: { reportId, action: 'WARN_USER' }
      });
    }

    if (dto.actionTaken === 'SUSPEND_USER') {
      if (!resolvedTargetUserId) {
        throw AppError.badRequest(
          'Target user could not be resolved for suspension.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }

      const targetUser = await User.findById(resolvedTargetUserId);
      if (!targetUser) {
        throw AppError.notFound('Target user not found.');
      }
      if (hasRoleAtLeast(targetUser.role, ctx.adminRole)) {
        throw AppError.forbidden('Cannot suspend a staff account of equal or higher privilege.');
      }

      targetUser.status = 'suspended';
      targetUser.banReason = dto.resolutionNote;
      await targetUser.save();

      const redis = getRedis();
      await redis.sadd('banned_users', resolvedTargetUserId);
      await redis.del(`seller_verified:${resolvedTargetUserId}`);
      await revokeAllUserSessions(resolvedTargetUserId);
      await getRealtimeEmitter().revokeUserSockets(
        resolvedTargetUserId,
        ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED
      );

      await Notification.create({
        userId: targetUser._id,
        type: 'ACCOUNT_STATUS',
        title: 'Account Temporarily Suspended',
        body: dto.resolutionNote,
        data: { reportId, status: 'suspended' }
      });
    }

    if (dto.actionTaken === 'ESCALATE_TO_LEAD') {
      const leads = await User.find({ role: 'ADMIN_LEAD', status: 'active' }).select('_id').lean();
      if (leads.length > 0) {
        await Notification.insertMany(
          leads.map((lead) => ({
            userId: lead._id,
            type: 'SECURITY_ALERT',
            title: 'Report Escalated to Trust & Safety Lead',
            body: dto.resolutionNote,
            data: { reportId }
          }))
        );
      }
    }

    report.status = dto.actionTaken === 'ESCALATE_TO_LEAD' ? 'investigating' : dto.status;
    report.assignedAdminId = new Types.ObjectId(ctx.adminId);
    report.resolutionNote = dto.resolutionNote;
    await report.save();

    const auditLog = await auditService.log({
      adminId: ctx.adminId,
      action: 'REPORT_ACTION',
      targetType: 'REPORT',
      targetId: report._id,
      details: {
        status: report.status,
        actionTaken: dto.actionTaken,
        resolutionNote: dto.resolutionNote
      },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent
    });

    return {
      reportId: report._id.toString(),
      status: report.status,
      auditLogId: auditLog._id.toString()
    };
  }

  async decideListingModeration(
    ctx: AdminRequestContext,
    listingId: string,
    dto: AdminListingModerationDecisionDto
  ) {
    if (ctx.adminRole === 'COMPLIANCE_OFFICER') {
      throw AppError.forbidden(
        'KYC Compliance Officers do not moderate listings (PRD §2.1-B).'
      );
    }

    const listing = await Listing.findById(listingId);
    if (!listing) {
      throw AppError.notFound('Listing not found.');
    }
    if (listing.status !== 'under_review') {
      throw AppError.conflict(`Listing is currently '${listing.status}', not 'under_review'.`);
    }

    const sellerIdStr = listing.sellerId.toString();

    if (dto.decision === 'APPROVE') {
      const rev = listing.pendingRevision;
      if (rev) {
        if (typeof rev['categoryId'] === 'string') {
          listing.categoryId = new Types.ObjectId(rev['categoryId']);
        }
        if (typeof rev['title'] === 'string') listing.title = rev['title'];
        if (typeof rev['description'] === 'string') listing.description = rev['description'];
        if (typeof rev['condition'] === 'string') {
          listing.condition = rev['condition'] as typeof listing.condition;
        }
        if (typeof rev['price'] === 'number') listing.price = rev['price'];
        if (typeof rev['isNegotiable'] === 'boolean') listing.isNegotiable = rev['isNegotiable'];
        if (typeof rev['contactPhone'] === 'string') listing.contactPhone = rev['contactPhone'];
        if (rev['attributes'] && typeof rev['attributes'] === 'object') {
          listing.attributes = new Map(Object.entries(rev['attributes'] as Record<string, unknown>));
        }
        if (Array.isArray(rev['images'])) {
          const imgs = rev['images'] as IListingImageEmbedded[];
          listing.images = imgs;
          listing.coverImageUrl =
            typeof rev['coverImageUrl'] === 'string'
              ? rev['coverImageUrl']
              : (imgs[0]?.cdnUrl ?? listing.coverImageUrl);
          await Promise.all(
            imgs.map((img, idx) =>
              ListingImage.updateOne(
                { r2Key: img.r2Key },
                { $set: { listingId: listing._id, sortOrder: idx } }
              )
            )
          );
        }
      }

      listing.status = 'active';
      listing.pendingRevision = null;
      listing.moderationEscalatedAt = null;
      await listing.save();

      await Notification.create({
        userId: listing.sellerId,
        type: 'LISTING_APPROVED',
        title: 'Listing Approved by Moderator',
        body: `Your listing "${listing.title}" is now active.`,
        data: { listingId, note: dto.note }
      });

      const auditLog = await auditService.log({
        adminId: ctx.adminId,
        action: 'LISTING_MODERATION_APPROVE',
        targetType: 'LISTING',
        targetId: listing._id,
        details: { sellerId: sellerIdStr, note: dto.note },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent
      });

      return {
        listingId: listing._id.toString(),
        status: listing.status,
        auditLogId: auditLog._id.toString()
      };
    }

    // REJECT
    if (listing.pendingRevision) {
      // Discard unsafe edit and keep last-approved state active
      listing.pendingRevision = null;
      listing.moderationEscalatedAt = null;
      listing.status = 'active';
      await listing.save();

      await Notification.create({
        userId: listing.sellerId,
        type: 'ACCOUNT_STATUS',
        title: 'Listing Edit Rejected',
        body: `Your recent edit to "${listing.title}" was rejected: ${dto.note}. Your previous approved version remains active.`,
        data: { listingId }
      });
    } else {
      await listingService.remove(sellerIdStr, listingId, {
        lockReason: 'LISTING_REMOVED_BY_MODERATOR',
        bypassOwnerCheck: true
      });
    }

    const refreshed = await Listing.findById(listingId).select('status').lean();
    const auditLog = await auditService.log({
      adminId: ctx.adminId,
      action: 'LISTING_MODERATION_REJECT',
      targetType: 'LISTING',
      targetId: listing._id,
      details: { sellerId: sellerIdStr, note: dto.note, resultingStatus: refreshed?.status },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent
    });

    return {
      listingId,
      status: refreshed?.status ?? 'deleted',
      auditLogId: auditLog._id.toString()
    };
  }

  async listAppeals(
    ctx: AdminRequestContext,
    query: { status?: string; cursor?: string; limit: number }
  ) {
    const filter: Record<string, unknown> = {};
    if (query.status) {
      filter['status'] = query.status;
    }
    if (query.cursor) {
      const decoded = decodeAdminCursor(query.cursor);
      filter['$or'] = [
        { submittedAt: { $gt: decoded.createdAt } },
        { submittedAt: decoded.createdAt, _id: { $gt: decoded.id } }
      ];
    }

    const rows = await BanAppeal.find(filter)
      .sort({ submittedAt: 1, _id: 1 })
      .limit(query.limit + 1)
      .lean();

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const storage = getStorage();

    const data = await Promise.all(
      pageRows.map(async (row) => {
        const signedEvidenceUrls = await Promise.all(
          (row.evidenceKeys ?? []).map((key) =>
            storage.presignGet(config.R2_PRIVATE_BUCKET, key, 900, { noStore: true })
          )
        );
        return {
          _id: row._id.toString(),
          userId: row.userId.toString(),
          appealReason: row.appealReason,
          contactEmailOrPhone: row.contactEmailOrPhone,
          evidenceKeys: row.evidenceKeys,
          signedEvidenceUrls,
          status: row.status,
          reviewedByAdminId: row.reviewedByAdminId ? row.reviewedByAdminId.toString() : null,
          reviewNote: row.reviewNote ?? null,
          submittedAt: new Date(row.submittedAt).toISOString(),
          resolvedAt: row.resolvedAt ? new Date(row.resolvedAt).toISOString() : null
        };
      })
    );

    let nextCursor: string | null = null;
    const last = hasMore ? pageRows.at(-1) : undefined;
    if (last) {
      nextCursor = Buffer.from(
        JSON.stringify({
          createdAt: new Date(last.submittedAt).toISOString(),
          id: last._id.toString()
        }),
        'utf8'
      ).toString('base64url');
    }

    await auditService.log({
      adminId: ctx.adminId,
      action: 'ADMIN_APPEAL_VIEW',
      targetType: 'APPEAL',
      targetId: pageRows[0]?._id ?? new Types.ObjectId(ctx.adminId),
      details: { count: data.length, statusFilter: query.status ?? 'all' },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent
    });

    return { data, meta: { nextCursor, hasMore } };
  }

  async decideAppeal(
    ctx: AdminRequestContext,
    appealId: string,
    dto: AdminAppealDecisionDto
  ) {
    const appeal = await BanAppeal.findById(appealId);
    if (!appeal) {
      throw AppError.notFound('Ban appeal not found.');
    }
    if (appeal.status !== 'pending' && appeal.status !== 'under_review') {
      throw AppError.conflict(`Ban appeal has already been '${appeal.status}'.`);
    }

    const now = new Date();
    const userIdStr = appeal.userId.toString();
    const adminObjId = new Types.ObjectId(ctx.adminId);

    if (dto.decision === 'APPROVE') {
      const targetUser = await User.findById(appeal.userId);
      if (!targetUser) {
        throw AppError.notFound('Appealing user account not found.');
      }

      const verifiedKyc = await IdentityVerification.findOne({
        userId: targetUser._id,
        status: 'verified',
        supersededAt: null
      })
        .select('+canonicalNidHash +compositeDobHash')
        .lean();

      appeal.status = 'approved';
      appeal.reviewedByAdminId = adminObjId;
      appeal.reviewNote = dto.reviewNote;
      appeal.resolvedAt = now;
      await appeal.save();

      targetUser.status = 'active';
      targetUser.bannedAt = null;
      targetUser.banReason = null;
      if (verifiedKyc) {
        targetUser.sellerProfile.isSellerVerified = true;
        targetUser.sellerProfile.kycStatus = 'verified';
      }
      await targetUser.save();

      const redis = getRedis();
      await redis.srem('banned_users', userIdStr);
      await redis.del(`seller_verified:${userIdStr}`);
      if (targetUser.deviceIds.length > 0) {
        await redis.srem('blacklisted_devices', ...targetUser.deviceIds);
      }
      if (verifiedKyc) {
        await redis.srem(
          'blacklisted_nid_hashes',
          verifiedKyc.canonicalNidHash,
          verifiedKyc.compositeDobHash
        );
        await getQueueProducer().enqueue(QUEUE_NAMES.SNAPSHOT_SYNC, 'sync-seller-snapshot', {
          sellerId: userIdStr
        });
      }

      await Notification.create({
        userId: targetUser._id,
        type: 'ACCOUNT_STATUS',
        title: 'Ban Appeal Approved',
        body: 'Your account has been reinstated following compliance review.',
        data: { appealId, status: 'approved' }
      });

      const auditLog = await auditService.log({
        adminId: ctx.adminId,
        action: 'APPEAL_APPROVE',
        targetType: 'APPEAL',
        targetId: appeal._id,
        details: { userId: userIdStr, reviewNote: dto.reviewNote },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent
      });

      return {
        appealId: appeal._id.toString(),
        status: 'approved',
        userReinstated: true,
        auditLogId: auditLog._id.toString()
      };
    }

    appeal.status = 'rejected';
    appeal.reviewedByAdminId = adminObjId;
    appeal.reviewNote = dto.reviewNote;
    appeal.resolvedAt = now;
    await appeal.save();

    await Notification.create({
      userId: appeal.userId,
      type: 'ACCOUNT_STATUS',
      title: 'Ban Appeal Rejected',
      body: `Your appeal was reviewed and declined: ${dto.reviewNote}`,
      data: { appealId, status: 'rejected' }
    });

    const auditLog = await auditService.log({
      adminId: ctx.adminId,
      action: 'APPEAL_REJECT',
      targetType: 'APPEAL',
      targetId: appeal._id,
      details: { userId: userIdStr, reviewNote: dto.reviewNote },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent
    });

    return {
      appealId: appeal._id.toString(),
      status: 'rejected',
      userReinstated: false,
      auditLogId: auditLog._id.toString()
    };
  }

  async banUser(ctx: AdminRequestContext, targetUserId: string, dto: AdminBanUserDto) {
    if (targetUserId === ctx.adminId) {
      throw AppError.forbidden(
        'Staff cannot execute a ban on their own account.',
        ERROR_CODES.SELF_INTERACTION_BLOCKED
      );
    }

    const targetUser = await User.findById(targetUserId);
    if (!targetUser) {
      throw AppError.notFound('Target user not found.');
    }

    // Staff cannot ban staff of an equal or higher role
    if (targetUser.role !== 'USER' && hasRoleAtLeast(targetUser.role, ctx.adminRole)) {
      throw AppError.forbidden(
        'Cannot ban a staff member with equal or higher role permissions.'
      );
    }

    const now = new Date();
    const kycDocs = await IdentityVerification.find({
      userId: targetUser._id,
      status: 'verified'
    })
      .select('+canonicalNidHash +compositeDobHash +guardianCanonicalNidHash')
      .lean();

    interface BanTxResult {
      listingsRemovedCount: number;
      contaminatedUserIds: string[];
      lockedThreadIds: string[];
    }

    const txResult = await withTransaction<BanTxResult>(async (session) => {
      targetUser.status = 'banned';
      targetUser.bannedAt = now;
      targetUser.banReason = dto.banReason;
      targetUser.activeListingCount = 0;
      targetUser.sellerProfile.isSellerVerified = false;
      targetUser.fcmToken = null;
      await targetUser.save({ session });

      const removableFilter = {
        sellerId: targetUser._id,
        status: { $in: ['draft', 'active', 'under_review', 'reserved', 'expired'] }
      };
      const removedRes = await Listing.updateMany(
        removableFilter,
        {
          $set: {
            status: 'deleted',
            deletedAt: now,
            pendingRevision: null,
            'sellerSnapshot.isSellerVerified': false
          }
        },
        { session }
      );

      // Also strip verified badge from historical sold listings
      await Listing.updateMany(
        { sellerId: targetUser._id },
        { $set: { 'sellerSnapshot.isSellerVerified': false } },
        { session }
      );

      // Contamination Rule (FR-KYC-01): If banned user is MINOR_GUARDIAN, suspend sibling minor/adult accounts sharing guardianCanonicalNidHash
      const guardianHashes = kycDocs
        .filter((k) => k.verificationType === 'MINOR_GUARDIAN' && k.guardianCanonicalNidHash)
        .map((k) => k.guardianCanonicalNidHash as string);

      const contaminatedUserIds: string[] = [];
      if (guardianHashes.length > 0) {
        const linkedVerifs = await IdentityVerification.find({
          userId: { $ne: targetUser._id },
          status: 'verified',
          supersededAt: null,
          $or: [
            { guardianCanonicalNidHash: { $in: guardianHashes } },
            { canonicalNidHash: { $in: guardianHashes } }
          ]
        })
          .select('userId')
          .session(session)
          .lean();

        const distinctLinkedIds = Array.from(
          new Set(linkedVerifs.map((v) => v.userId.toString()))
        );

        if (distinctLinkedIds.length > 0) {
          const linkedObjIds = distinctLinkedIds.map((id) => new Types.ObjectId(id));
          const activeLinkedUsers = await User.find({
            _id: { $in: linkedObjIds },
            status: 'active',
            role: 'USER'
          })
            .select('_id')
            .session(session)
            .lean();

          if (activeLinkedUsers.length > 0) {
            const toSuspendIds = activeLinkedUsers.map((u) => u._id);
            contaminatedUserIds.push(...toSuspendIds.map((id) => id.toString()));

            await User.updateMany(
              { _id: { $in: toSuspendIds } },
              {
                $set: {
                  status: 'suspended',
                  banReason: 'GUARDIAN_NID_CONTAMINATION_AUDIT',
                  activeListingCount: 0,
                  'sellerProfile.isSellerVerified': false
                }
              },
              { session }
            );

            await Listing.updateMany(
              {
                sellerId: { $in: toSuspendIds },
                status: { $in: ['draft', 'active', 'under_review', 'reserved', 'expired'] }
              },
              {
                $set: {
                  status: 'deleted',
                  deletedAt: now,
                  'sellerSnapshot.isSellerVerified': false
                }
              },
              { session }
            );
          }
        }
      }

      const allAffectedUserObjIds = [
        targetUser._id,
        ...contaminatedUserIds.map((id) => new Types.ObjectId(id))
      ];

      const openThreads = await ChatThread.find({
        $or: [
          { buyerId: { $in: allAffectedUserObjIds } },
          { sellerId: { $in: allAffectedUserObjIds } }
        ],
        isLocked: false
      })
        .select('_id')
        .session(session);

      const lockedThreadIds = openThreads.map((t) => t._id.toString());
      if (openThreads.length > 0) {
        const tObjIds = openThreads.map((t) => t._id);
        await ChatThread.updateMany(
          { _id: { $in: tObjIds } },
          { $set: { isLocked: true, lockReason: 'ACCOUNT_BANNED' } },
          { session }
        );
        await ChatThread.updateMany(
          { _id: { $in: tObjIds }, 'currentOffer.status': 'pending' },
          { $set: { 'currentOffer.status': 'superseded' } },
          { session }
        );
        await ChatMessage.insertMany(
          tObjIds.map((tId) => ({
            threadId: tId,
            clientMessageId: crypto.randomUUID(),
            senderId: targetUser._id,
            type: 'SYSTEM' as const,
            body: 'This conversation has been closed by Becha-Kena Trust & Safety.',
            moderationFlag: 'CLEAN' as const
          })),
          { session }
        );
      }

      return {
        listingsRemovedCount: removedRes.modifiedCount,
        contaminatedUserIds,
        lockedThreadIds
      };
    });

    const redis = getRedis();
    const emitter = getRealtimeEmitter();
    const allRevokedUsers = [targetUserId, ...txResult.contaminatedUserIds];

    await redis.sadd('banned_users', ...allRevokedUsers);
    await Promise.all(
      allRevokedUsers.flatMap((uid) => [
        redis.del(`seller_verified:${uid}`),
        revokeAllUserSessions(uid),
        emitter.revokeUserSockets(uid, ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED)
      ])
    );

    await Promise.all(
      txResult.lockedThreadIds.map((tId) =>
        emitter.emitThreadLocked(tId, {
          threadId: tId,
          isLocked: true,
          lockReason: 'ACCOUNT_BANNED'
        })
      )
    );

    if (dto.blacklistCanonicalNid && kycDocs.length > 0) {
      const hashesToBlock: string[] = [];
      for (const k of kycDocs) {
        if (k.canonicalNidHash && !k.canonicalNidHash.startsWith('pending_')) {
          hashesToBlock.push(k.canonicalNidHash);
        }
        if (k.compositeDobHash) {
          hashesToBlock.push(k.compositeDobHash);
        }
      }
      if (hashesToBlock.length > 0) {
        await redis.sadd('blacklisted_nid_hashes', ...hashesToBlock);
      }
    }

    if (dto.blacklistDeviceIds && targetUser.deviceIds.length > 0) {
      await redis.sadd('blacklisted_devices', ...targetUser.deviceIds);
    }

    const auditLog = await auditService.log({
      adminId: ctx.adminId,
      action: 'USER_BAN',
      targetType: 'USER',
      targetId: targetUser._id,
      details: {
        banReason: dto.banReason,
        internalEvidenceNote: dto.internalEvidenceNote,
        blacklistCanonicalNid: dto.blacklistCanonicalNid,
        blacklistDeviceIds: dto.blacklistDeviceIds,
        listingsRemovedCount: txResult.listingsRemovedCount,
        linkedMinorAccountsSuspended: txResult.contaminatedUserIds.length,
        contaminatedUserIds: txResult.contaminatedUserIds
      },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent
    });

    return {
      bannedUserId: targetUserId,
      status: 'banned',
      redisBlacklisted: true,
      listingsRemovedCount: txResult.listingsRemovedCount,
      linkedMinorAccountsSuspended: txResult.contaminatedUserIds.length,
      auditLogId: auditLog._id.toString()
    };
  }

  async exportWarrantBundle(ctx: AdminRequestContext, dto: AdminWarrantExportDto) {
    const targetUser = await User.findById(dto.targetUserId).lean();
    if (!targetUser) {
      throw AppError.notFound('Target user not found for warrant export.');
    }

    const targetObjId = new Types.ObjectId(dto.targetUserId);
    const [kycDocs, listings, revealLogs, threads, auditRecords] = await Promise.all([
      IdentityVerification.find({ userId: targetObjId })
        .select(
          '+canonicalNidHash +compositeDobHash +guardianCanonicalNidHash +storageKeys +porichoyRefId +porichoyResponse'
        )
        .lean(),
      Listing.find({ sellerId: targetObjId }).lean(),
      PhoneRevealLog.find({ $or: [{ sellerId: targetObjId }, { buyerId: targetObjId }] })
        .select('+phoneRevealed +ipAddress')
        .lean(),
      ChatThread.find({ $or: [{ sellerId: targetObjId }, { buyerId: targetObjId }] }).lean(),
      AdminAuditLog.find({ targetId: targetObjId }).sort({ createdAt: 1 }).lean()
    ]);

    const decryptedKyc = kycDocs.map((k) => {
      let parsedPorichoy: unknown = k.porichoyResponse ?? null;
      if (typeof k.porichoyResponse === 'string') {
        try {
          parsedPorichoy = JSON.parse(
            decryptAesGcm(k.porichoyResponse, config.KYC_RESPONSE_ENC_KEY)
          );
        } catch {
          parsedPorichoy = { decryptionError: true };
        }
      }
      return {
        ...k,
        porichoyResponse: parsedPorichoy
      };
    });

    const threadBundles = await Promise.all(
      threads.map(async (th) => {
        const messages = await ChatMessage.find({ threadId: th._id })
          .sort({ createdAt: 1 })
          .lean();
        return { thread: th, messages };
      })
    );

    ensureZipEncryptedFormat();
    const archivePassword = randomToken(16);
    const archive = archiver.create('zip-encrypted', {
      zlib: { level: 8 },
      encryptionMethod: 'aes256',
      password: archivePassword
    } as archiver.ArchiverOptions);

    const chunks: Buffer[] = [];
    const zipBufferPromise = new Promise<Buffer>((resolve, reject) => {
      archive.on('data', (chunk: Buffer) => chunks.push(chunk));
      archive.on('end', () => resolve(Buffer.concat(chunks)));
      archive.on('error', (err) => reject(err));
    });

    archive.append(
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          warrantReferenceNumber: dto.warrantReferenceNumber,
          issuingAuthority: dto.issuingAuthority,
          user: targetUser
        },
        null,
        2
      ),
      { name: 'user.json' }
    );
    archive.append(JSON.stringify(decryptedKyc, null, 2), { name: 'kyc.json' });
    archive.append(JSON.stringify(listings, null, 2), { name: 'listings.json' });
    archive.append(JSON.stringify(revealLogs, null, 2), { name: 'phone_reveal_logs.json' });
    archive.append(JSON.stringify(auditRecords, null, 2), { name: 'audit.json' });

    for (const tb of threadBundles) {
      archive.append(JSON.stringify(tb, null, 2), {
        name: `chats/thread_${tb.thread._id.toString()}.json`
      });
    }

    const storage = getStorage();
    if (dto.includeKycImages) {
      for (const k of kycDocs) {
        const entries: Array<[string, string]> = [
          [`front_${k._id.toString()}.enc`, k.storageKeys.frontKey],
          [`back_${k._id.toString()}.enc`, k.storageKeys.backKey],
          [`selfie_${k._id.toString()}.enc`, k.storageKeys.selfieKey]
        ];
        for (const [entryName, key] of entries) {
          try {
            const imgBuf = await storage.getObject(config.R2_PRIVATE_BUCKET, key);
            archive.append(imgBuf, { name: `kyc_images/${entryName}` });
          } catch {
            // Skip missing object gracefully while preserving manifest
          }
        }
      }
    }

    await archive.finalize();
    const zipBuffer = await zipBufferPromise;

    const warrantKey = buildWarrantKey(dto.warrantReferenceNumber);
    await storage.putObject(
      config.R2_PRIVATE_BUCKET,
      warrantKey,
      zipBuffer,
      'application/zip',
      { serverSideEncryption: true, cacheControl: 'no-store, private' }
    );
    const exportDownloadUrl = await storage.presignGet(
      config.R2_PRIVATE_BUCKET,
      warrantKey,
      300,
      { noStore: true }
    );

    const auditLog = await auditService.log({
      adminId: ctx.adminId,
      action: 'WARRANT_EXPORT',
      targetType: 'USER',
      targetId: targetObjId,
      details: {
        warrantReferenceNumber: dto.warrantReferenceNumber,
        issuingAuthority: dto.issuingAuthority,
        includeKycImages: dto.includeKycImages,
        zipBytes: zipBuffer.length
      },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent
    });

    return {
      exportDownloadUrl,
      archivePassword,
      expiresInSeconds: 300,
      auditLogId: auditLog._id.toString()
    };
  }

  async getQueueHealth(ctx: AdminRequestContext) {
    const report = await getQueueProducer().getQueueHealth();

    await auditService.log({
      adminId: ctx.adminId,
      action: 'ADMIN_QUEUE_HEALTH_VIEW',
      targetType: 'SYSTEM',
      targetId: new Types.ObjectId(ctx.adminId),
      details: { deadLetterTotal: report.deadLetterTotal },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent
    });

    return report;
  }

  async updateCategory(
    ctx: AdminRequestContext,
    categoryId: string,
    dto: AdminUpdateCategoryDto
  ) {
    if (
      dto.minPriceBDT === undefined &&
      dto.maxPriceBDT === undefined &&
      dto.isActive === undefined
    ) {
      throw AppError.badRequest(
        'Provide at least one category field to update.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const category = await Category.findById(categoryId);
    if (!category) {
      throw AppError.notFound('Category not found.');
    }

    const before = {
      minPriceBDT: category.minPriceBDT,
      maxPriceBDT: category.maxPriceBDT ?? null,
      isActive: category.isActive
    };

    const nextMin = dto.minPriceBDT ?? category.minPriceBDT;
    const nextMax =
      dto.maxPriceBDT !== undefined ? dto.maxPriceBDT : (category.maxPriceBDT ?? null);
    if (nextMax !== null && nextMin > nextMax) {
      throw AppError.badRequest(
        'minPriceBDT cannot exceed maxPriceBDT.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    if (dto.minPriceBDT !== undefined) category.minPriceBDT = dto.minPriceBDT;
    if (dto.maxPriceBDT !== undefined) category.maxPriceBDT = dto.maxPriceBDT;
    if (dto.isActive !== undefined) category.isActive = dto.isActive;
    await category.save();

    await categoryService.invalidateTree();

    const auditLog = await auditService.log({
      adminId: ctx.adminId,
      action: 'CATEGORY_UPDATE',
      targetType: 'SYSTEM',
      targetId: category._id,
      details: {
        slug: category.slug,
        before,
        after: {
          minPriceBDT: category.minPriceBDT,
          maxPriceBDT: category.maxPriceBDT ?? null,
          isActive: category.isActive
        }
      },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent
    });

    return {
      _id: category._id.toString(),
      slug: category.slug,
      minPriceBDT: category.minPriceBDT,
      maxPriceBDT: category.maxPriceBDT ?? null,
      isActive: category.isActive,
      auditLogId: auditLog._id.toString()
    };
  }
}

export const adminService = new AdminService();
