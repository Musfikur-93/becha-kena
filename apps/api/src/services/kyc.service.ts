import {
  ERROR_CODES,
  LIMITS,
  type KycSubmitDto,
  type KycUploadUrlsDto,
  type KycUpgradeAdultDto
} from '@becha-kena/shared';

import { getKycProvider, getPorichoyVerifyBreaker } from '../adapters/porichoy/index.js';
import { getStorage } from '../adapters/storage/index.js';
import { config } from '../config/env.js';
import { withTransaction } from '../config/mongo.js';
import { getRedis } from '../config/redis.js';
import { QUEUE_NAMES, getQueueProducer } from '../jobs/queues.js';
import { IdentityVerification, User } from '../models/index.js';
import { identityVerificationRepository } from '../repositories/index.js';
import { AppError } from '../utils/AppError.js';
import { encryptAesGcm, hmacSha256, sha256 } from '../utils/crypto.js';
import { buildKycKey } from '../utils/storageKeys.js';

import { toKycStatusDto } from './presenters/userPresenter.js';

function calculateUtcAge(dobIso: string, referenceDate: Date = new Date()): number {
  const parts = dobIso.split('-').map(Number);
  const year = parts[0] ?? 0;
  const month = parts[1] ?? 1;
  const day = parts[2] ?? 1;

  let age = referenceDate.getUTCFullYear() - year;
  const currentMonth = referenceDate.getUTCMonth() + 1;
  const currentDay = referenceDate.getUTCDate();
  if (currentMonth < month || (currentMonth === month && currentDay < day)) {
    age -= 1;
  }
  return age;
}

function normalizeFullName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ');
}

export class KycService {
  async createUploadUrls(userId: string, dto: KycUploadUrlsDto) {
    const storage = getStorage();
    const frontKey = buildKycKey(userId, 'front');
    const backKey = buildKycKey(userId, 'back');
    const selfieKey = buildKycKey(userId, 'selfie');

    const [frontUrl, backUrl, selfieUrl] = await Promise.all([
      storage.presignPut(config.R2_PRIVATE_BUCKET, frontKey, dto.files.frontMimeType, 300),
      storage.presignPut(config.R2_PRIVATE_BUCKET, backKey, dto.files.backMimeType, 300),
      storage.presignPut(config.R2_PRIVATE_BUCKET, selfieKey, dto.files.selfieMimeType, 300)
    ]);

    const redis = getRedis();
    await redis.sadd(`kyc_keys:${userId}`, frontKey, backKey, selfieKey);
    await redis.expire(`kyc_keys:${userId}`, 3600);

    return {
      expiresInSeconds: 300,
      uploads: {
        front: { uploadUrl: frontUrl, storageKey: frontKey },
        back: { uploadUrl: backUrl, storageKey: backKey },
        selfie: { uploadUrl: selfieUrl, storageKey: selfieKey }
      }
    };
  }

  async submit(
    userId: string,
    dto: KycSubmitDto,
    options: { isUpgrade?: boolean } = {}
  ): Promise<{ httpStatus: 200 | 202; data: Record<string, unknown> }> {
    const user = await User.findById(userId);
    if (!user || user.status !== 'active') {
      throw AppError.forbidden('Account is not active.', ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED);
    }

    if (!options.isUpgrade && user.sellerProfile.isSellerVerified) {
      throw AppError.conflict(
        'Seller identity is already verified.',
        ERROR_CODES.DUPLICATE_SUBMISSION
      );
    }

    // 1. Validate age constraints (PRD §4 VAL)
    const dobAge = calculateUtcAge(dto.dob);
    if (dto.verificationType === 'ADULT_SELF') {
      if (dobAge < 18) {
        throw AppError.badRequest(
          'Adult self-verification requires age >= 18 years.',
          ERROR_CODES.VALIDATION_ERROR,
          [{ field: 'dob', code: 'AGE_BELOW_18', message: 'Seller must be at least 18 years old.' }]
        );
      }
    } else {
      if (dto.sellerDob && calculateUtcAge(dto.sellerDob) >= 18) {
        throw AppError.badRequest(
          'Users aged 18 or older must use ADULT_SELF verification.',
          ERROR_CODES.VALIDATION_ERROR,
          [{ field: 'sellerDob', code: 'AGE_NOT_MINOR', message: 'Seller must be under 18.' }]
        );
      }
      const rel = dto.guardianRelationship;
      const minGuardianAge = rel === 'ADULT_SIBLING' || rel === 'LEGAL_GUARDIAN' ? 21 : 18;
      if (dobAge < minGuardianAge) {
        throw AppError.badRequest(
          `Guardian with relationship '${rel}' must be at least ${minGuardianAge} years old.`,
          ERROR_CODES.VALIDATION_ERROR,
          [
            {
              field: 'dob',
              code: 'GUARDIAN_UNDERAGE',
              message: `Guardian must be at least ${minGuardianAge} years old.`
            }
          ]
        );
      }
    }

    // 2. Verify all storage keys were issued to this user and uploaded to private R2
    const redis = getRedis();
    const storage = getStorage();
    const keysToCheck = [
      dto.storageKeys.frontKey,
      dto.storageKeys.backKey,
      dto.storageKeys.selfieKey
    ];

    for (const key of keysToCheck) {
      if (!key.startsWith(`kyc/${userId}/`)) {
        throw AppError.badRequest(
          'Storage key does not belong to authenticated user.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      const issued = await redis.sismember(`kyc_keys:${userId}`, key);
      if (!issued) {
        throw AppError.badRequest(
          'Storage key was not issued by upload-urls or has expired.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      const head = await storage.headObject(config.R2_PRIVATE_BUCKET, key);
      if (!head) {
        throw AppError.badRequest(
          'Uploaded KYC document missing from private storage.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
    }

    const compositeDobHash = hmacSha256(
      config.NID_HMAC_SECRET,
      `${dto.dob}:${normalizeFullName(dto.fullName)}`
    );

    // 3. Query Porichoy API via opossum circuit breaker with retry
    let nidResult;
    try {
      nidResult = await getPorichoyVerifyBreaker().fire({
        nidNumber: dto.nidNumber,
        dob: dto.dob,
        fullName: dto.fullName
      });
    } catch {
      // Circuit breaker open / timeout -> graceful fallback to manual review queue (202 Accepted)
      const fallbackRecord = await withTransaction(async (session) => {
        const [doc] = await IdentityVerification.create(
          [
            {
              userId: user._id,
              verificationType: dto.verificationType,
              status: 'manual_review',
              canonicalNidHash: `pending_${sha256(`${userId}:${Date.now()}`)}`,
              compositeDobHash,
              guardianName: dto.guardianName ?? null,
              guardianRelationship: dto.guardianRelationship ?? null,
              storageKeys: dto.storageKeys,
              livenessScore: 0,
              reviewNote: 'Auto-queued due to Porichoy upstream timeout or unavailability.',
              submittedAt: new Date()
            }
          ],
          { session }
        );

        await User.updateOne(
          { _id: user._id },
          { $set: { 'sellerProfile.kycStatus': 'manual_review' } },
          { session }
        );
        return doc;
      });

      await redis.srem(`kyc_keys:${userId}`, ...keysToCheck);
      await getQueueProducer().enqueue(QUEUE_NAMES.KYC_NOTIFICATION, 'kyc-status-notify', {
        userId,
        type: 'KYC_MANUAL_REVIEW',
        verificationId: fallbackRecord?._id.toString()
      });

      return {
        httpStatus: 202,
        data: {
          verificationId: fallbackRecord?._id.toString(),
          status: 'manual_review',
          isSellerVerified: user.sellerProfile.isSellerVerified,
          message:
            'National ID server is temporarily busy. Your documents have been queued for priority verification by our compliance team (within 4 hours).'
        }
      };
    }

    // 4. Compute HMAC hashes using canonical 10-digit Smart NID (FR-KYC-02)
    const canonicalNidHash = hmacSha256(config.NID_HMAC_SECRET, nidResult.canonicalSmartNid);

    // 5. Ban evasion check against blacklisted hashes
    const [nidBanned, dobBanned] = await Promise.all([
      redis.sismember('blacklisted_nid_hashes', canonicalNidHash),
      redis.sismember('blacklisted_nid_hashes', compositeDobHash)
    ]);
    if (nidBanned || dobBanned) {
      throw AppError.forbidden(
        'This National ID is ineligible for registration due to a prior permanent ban.',
        ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED
      );
    }

    // 6. Enforce 1 Canonical NID = 1 Adult Account OR Max 2 Minor Accounts per Guardian NID
    if (dto.verificationType === 'ADULT_SELF') {
      const existingAdult = await IdentityVerification.findOne({
        canonicalNidHash,
        verificationType: 'ADULT_SELF',
        status: 'verified',
        userId: { $ne: user._id }
      }).lean();

      if (existingAdult) {
        throw AppError.conflict(
          'This National ID is already registered to another verified Becha-Kena account.',
          ERROR_CODES.NID_ALREADY_REGISTERED
        );
      }
    } else {
      const activeMinorCount =
        await identityVerificationRepository.countActiveMinorsByGuardianHash(canonicalNidHash);
      if (activeMinorCount >= LIMITS.MAX_MINORS_PER_GUARDIAN) {
        throw AppError.unprocessable(
          `A Guardian NID can sponsor a maximum of ${LIMITS.MAX_MINORS_PER_GUARDIAN} active under-18 seller accounts.`,
          ERROR_CODES.GUARDIAN_MINOR_LIMIT_REACHED
        );
      }
    }

    // 7. In-memory face liveness check (buffer never persisted or logged)
    let livenessScore = 0;
    if (nidResult.matched && !nidResult.isDeceased) {
      const selfieBuffer = await storage.getObject(
        config.R2_PRIVATE_BUCKET,
        dto.storageKeys.selfieKey
      );
      const faceRes = await getKycProvider().matchFace({
        selfie: selfieBuffer,
        nidPhotoRef: nidResult.nidPhotoRef
      });
      livenessScore = faceRes.score;
    }

    let status: 'verified' | 'manual_review' | 'rejected';
    let rejectionReason: string | null = null;

    if (!nidResult.matched) {
      status = 'rejected';
      rejectionReason = 'NID_DOB_MISMATCH';
    } else if (nidResult.isDeceased) {
      status = 'rejected';
      rejectionReason = 'NID_DECEASED';
    } else if (livenessScore >= LIMITS.KYC_AUTO_APPROVE_SCORE) {
      status = 'verified';
    } else if (livenessScore >= LIMITS.KYC_HARD_REJECT_SCORE) {
      status = 'manual_review';
    } else {
      status = 'rejected';
      rejectionReason = 'FACE_LIVENESS_FAIL';
    }

    const encryptedPorichoyPayload = encryptAesGcm(
      JSON.stringify(nidResult.raw),
      config.KYC_RESPONSE_ENC_KEY
    );
    const now = new Date();

    const savedVerification = await withTransaction(async (session) => {
      if (options.isUpgrade && status === 'verified') {
        await IdentityVerification.updateMany(
          {
            userId: user._id,
            verificationType: 'MINOR_GUARDIAN',
            status: 'verified',
            supersededAt: null
          },
          {
            $set: {
              supersededAt: now,
              reviewNote: 'Detached after user upgraded to ADULT_SELF verification.'
            }
          },
          { session }
        );
      }

      const [createdDoc] = await IdentityVerification.create(
        [
          {
            userId: user._id,
            verificationType: dto.verificationType,
            status,
            canonicalNidHash,
            compositeDobHash,
            guardianCanonicalNidHash:
              dto.verificationType === 'MINOR_GUARDIAN' ? canonicalNidHash : null,
            guardianName: dto.guardianName ?? null,
            guardianRelationship: dto.guardianRelationship ?? null,
            storageKeys: dto.storageKeys,
            porichoyRefId: nidResult.refId,
            porichoyResponse: encryptedPorichoyPayload,
            livenessScore,
            rejectionReason,
            submittedAt: now,
            verifiedAt: status === 'verified' ? now : null
          }
        ],
        { session }
      );

      if (status === 'verified') {
        const userSet: Record<string, unknown> = {
          'sellerProfile.kycStatus': 'verified',
          'sellerProfile.isSellerVerified': true,
          'sellerProfile.verifiedAt': now
        };
        if (!user.sellerProfile.displayName) {
          userSet['sellerProfile.displayName'] = nidResult.nameOnRecord;
        }
        await User.updateOne({ _id: user._id }, { $set: userSet }, { session });
      } else {
        await User.updateOne(
          { _id: user._id },
          { $set: { 'sellerProfile.kycStatus': status } },
          { session }
        );
      }

      return createdDoc;
    });

    await redis.srem(`kyc_keys:${userId}`, ...keysToCheck);
    await redis.del(`seller_verified:${userId}`);

    const notifType =
      status === 'verified'
        ? 'KYC_APPROVED'
        : status === 'manual_review'
          ? 'KYC_MANUAL_REVIEW'
          : 'KYC_REJECTED';

    await getQueueProducer().enqueue(QUEUE_NAMES.KYC_NOTIFICATION, 'kyc-status-notify', {
      userId,
      type: notifType,
      verificationId: savedVerification?._id.toString(),
      rejectionReason
    });

    if (status === 'verified') {
      await getQueueProducer().enqueue(QUEUE_NAMES.SNAPSHOT_SYNC, 'sync-seller-snapshot', {
        sellerId: userId
      });
    }

    if (options.isUpgrade) {
      return {
        httpStatus: 200,
        data: {
          verificationType: 'ADULT_SELF',
          status,
          detachedFromGuardian: status === 'verified'
        }
      };
    }

    return {
      httpStatus: 200,
      data: {
        verificationId: savedVerification?._id.toString(),
        status,
        isSellerVerified: status === 'verified',
        livenessScore,
        ...(rejectionReason ? { rejectionReason } : {}),
        message:
          status === 'verified'
            ? 'Verified! You can now post up to 5 free listings.'
            : status === 'manual_review'
              ? 'Your documents have been routed for priority manual review (within 4 hours).'
              : 'Identity verification was rejected. Please review the rejection reason and retry.',
        verifiedAt: status === 'verified' ? now.toISOString() : null
      }
    };
  }

  async getStatus(userId: string) {
    const user = await User.findById(userId).lean();
    if (!user) {
      throw AppError.notFound('User not found.');
    }

    const latest = await identityVerificationRepository.findLatestByUser(userId);
    if (!latest) {
      throw AppError.notFound('No KYC verification submission found.');
    }

    return toKycStatusDto(latest, user.sellerProfile.isSellerVerified);
  }

  async upgradeAdult(userId: string, dto: KycUpgradeAdultDto) {
    const current = await IdentityVerification.findOne({
      userId,
      verificationType: 'MINOR_GUARDIAN',
      status: 'verified',
      supersededAt: null
    });

    if (!current) {
      throw AppError.forbidden(
        'Only active MINOR_GUARDIAN verified accounts can upgrade to adult self-NID verification.'
      );
    }

    return this.submit(
      userId,
      {
        verificationType: 'ADULT_SELF',
        nidNumber: dto.nidNumber,
        fullName: dto.fullName,
        dob: dto.dob,
        storageKeys: dto.storageKeys
      },
      { isUpgrade: true }
    );
  }
}

export const kycService = new KycService();
