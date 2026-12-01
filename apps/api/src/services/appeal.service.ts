import {
  ERROR_CODES,
  type AppealUploadUrlsDto,
  type CreateAppealDto
} from '@becha-kena/shared';

import { getStorage } from '../adapters/storage/index.js';
import { config } from '../config/env.js';
import { getRedis } from '../config/redis.js';
import { BanAppeal, User } from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import { constantTimeEqual, hmacSha256 } from '../utils/crypto.js';
import { buildAppealEvidenceKey } from '../utils/storageKeys.js';

import { otpService } from './otp.service.js';

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf'
};

export class AppealService {
  private async verifyAppealOtp(
    phoneNumber: string,
    otpCode: string,
    consumeProof: boolean
  ): Promise<void> {
    const redis = getRedis();
    const proofKey = `appeal_otp_verified:${phoneNumber}`;
    const candidateHash = hmacSha256(config.OTP_HMAC_SECRET, otpCode);
    const cachedProof = await redis.get(proofKey);

    if (cachedProof && constantTimeEqual(candidateHash, cachedProof)) {
      if (consumeProof) {
        await redis.del(proofKey);
      }
      return;
    }

    await otpService.verifyOtp(phoneNumber, otpCode);
    if (!consumeProof) {
      await redis.set(proofKey, candidateHash, 'EX', 600);
    }
  }

  private async resolveAppealEligibleUser(phoneNumber: string) {
    const user = await User.findOne({ phoneNumber }).select('_id status').lean();
    if (!user || user.status === 'deleted') {
      throw AppError.notFound('No account found for this phone number.');
    }
    if (user.status !== 'banned' && user.status !== 'suspended') {
      throw AppError.forbidden(
        'Only suspended or banned accounts may submit a ban appeal.'
      );
    }
    return user;
  }

  async createUploadUrls(dto: AppealUploadUrlsDto) {
    await this.verifyAppealOtp(dto.phoneNumber, dto.otpCode, false);
    const user = await this.resolveAppealEligibleUser(dto.phoneNumber);
    const userId = user._id.toString();

    const storage = getStorage();
    const uploads = await Promise.all(
      dto.mimeTypes.map(async (mimeType) => {
        const ext = MIME_TO_EXT[mimeType] ?? 'webp';
        const storageKey = buildAppealEvidenceKey(userId, ext);
        const uploadUrl = await storage.presignPut(
          config.R2_PRIVATE_BUCKET,
          storageKey,
          mimeType,
          300
        );
        return { uploadUrl, storageKey, mimeType };
      })
    );

    const redis = getRedis();
    if (uploads.length > 0) {
      await redis.sadd(
        `appeal_keys:${userId}`,
        ...uploads.map((u) => u.storageKey)
      );
      await redis.expire(`appeal_keys:${userId}`, 3600);
    }

    return {
      expiresInSeconds: 300,
      uploads
    };
  }

  async submitAppeal(dto: CreateAppealDto) {
    await this.verifyAppealOtp(dto.phoneNumber, dto.otpCode, true);
    const user = await this.resolveAppealEligibleUser(dto.phoneNumber);
    const userId = user._id.toString();

    const existingOpen = await BanAppeal.findOne({
      userId: user._id,
      status: { $in: ['pending', 'under_review'] }
    }).lean();

    if (existingOpen) {
      throw AppError.conflict(
        'An appeal for this account is already pending or under review.',
        ERROR_CODES.DUPLICATE_SUBMISSION
      );
    }

    const expectedPrefix = `appeals/${userId}/`;
    for (const key of dto.evidenceKeys) {
      if (!key.startsWith(expectedPrefix) || key.includes('..')) {
        throw AppError.badRequest(
          'Evidence storage key must be uploaded via your appeal upload-urls folder.',
          ERROR_CODES.VALIDATION_ERROR,
          [
            {
              field: 'evidenceKeys',
              code: ERROR_CODES.VALIDATION_ERROR,
              message: 'Invalid appeal evidence key prefix.'
            }
          ]
        );
      }
    }

    const appeal = await BanAppeal.create({
      userId: user._id,
      appealReason: dto.appealReason,
      contactEmailOrPhone: dto.contactEmailOrPhone,
      evidenceKeys: dto.evidenceKeys,
      status: 'pending',
      submittedAt: new Date()
    });

    await getRedis().del(`appeal_keys:${userId}`);

    return {
      appealId: appeal._id.toString(),
      status: appeal.status,
      submittedAt: appeal.submittedAt.toISOString()
    };
  }
}

export const appealService = new AppealService();
