import {
  ERROR_CODES,
  LIMITS,
  type OtpVerifyDto,
  type PhoneMigrationDto
} from '@becha-kena/shared';

import { getKycProvider, getPorichoyVerifyBreaker } from '../adapters/porichoy/index.js';
import { getStorage } from '../adapters/storage/index.js';
import { checkSlidingWindows } from '../api/middlewares/rateLimit.js';
import { config } from '../config/env.js';
import { withTransaction } from '../config/mongo.js';
import { getRedis } from '../config/redis.js';
import { IdentityVerification, User, type IUser } from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import { constantTimeEqual, hmacSha256, verifyPinHash } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';

import { notificationService } from './notification.service.js';
import { otpService } from './otp.service.js';
import { toAuthUserDto, type AuthUserDto } from './presenters/userPresenter.js';
import {
  issueSession,
  revokeAllUserSessions,
  revokeSingleRefreshToken,
  rotateRefreshToken
} from './token.service.js';

export interface LoginResult {
  tokens: { accessToken: string; refreshToken: string };
  body: {
    isNewUser: boolean;
    requiresPinVerification: boolean;
    nextRoute: string;
    user: AuthUserDto;
  };
}

export class AuthService {
  async verifyOtpAndLogin(
    dto: OtpVerifyDto,
    deviceId: string,
    _ip?: string
  ): Promise<LoginResult> {
    const redis = getRedis();

    const isBlacklistedDevice = await redis.sismember('blacklisted_devices', deviceId);
    if (isBlacklistedDevice) {
      throw AppError.forbidden(
        'This device has been blocked due to policy violations.',
        ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED
      );
    }

    await otpService.verifyOtp(dto.phoneNumber, dto.otpCode);

    let isNewUser = false;
    let requiresPinVerification = false;
    let user = await User.findOne({ phoneNumber: dto.phoneNumber }).select('+accountPinHash');

    if (!user) {
      isNewUser = true;
      const createdUser = await User.findOneAndUpdate<IUser>(
        { phoneNumber: dto.phoneNumber },
        {
          $setOnInsert: {
            phoneNumber: dto.phoneNumber,
            role: 'USER',
            status: 'active',
            phoneVerified: true,
            activeListingCount: 0,
            trustScore: 0.0,
            completedDealsCount: 0,
            deviceIds: [deviceId],
            lastActiveAt: new Date()
          }
        },
        { upsert: true, new: true }
      )
        .select('+accountPinHash')
        .exec();

      user = createdUser as unknown as typeof user;

      if (!user) {
        throw AppError.fromCode(
          ERROR_CODES.INTERNAL_SERVER_ERROR,
          'Failed to create user account.'
        );
      }
    } else {
      if (user.status !== 'active') {
        throw AppError.forbidden(
          'This account has been suspended, banned, or deleted.',
          ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED
        );
      }

      const isBanned = await redis.sismember('banned_users', user._id.toString());
      if (isBanned) {
        throw AppError.forbidden(
          'This account has been suspended or banned.',
          ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED
        );
      }

      const dormantCutoffMs = LIMITS.DORMANT_DAYS * 24 * 60 * 60 * 1000;
      const isDormant = Date.now() - user.lastActiveAt.getTime() > dormantCutoffMs;
      const isNewDevice = !user.deviceIds.includes(deviceId);

      if (isDormant && isNewDevice) {
        if (user.accountPinHash) {
          await redis.set(`pin_required:${user._id.toString()}:${deviceId}`, '1', 'EX', 86400);
          requiresPinVerification = true;
        }

        // Always send SECURITY_ALERT (FR-AUTH-02 / PRD §6) — cannot be disabled
        await notificationService.notify(
          user._id,
          'SECURITY_ALERT',
          {
            title: 'Security Alert: Login from New Device',
            body: 'A new device accessed your dormant account. If this was not you, freeze your account immediately.',
            data: { action: 'SECURITY_REVIEW' }
          },
          ['in_app', 'push', 'sms']
        );
      }

      const updatedDevices = Array.from(new Set([...user.deviceIds, deviceId])).slice(-10);
      user.deviceIds = updatedDevices;
      user.lastActiveAt = new Date();
      await user.save();
    }

    const tokens = await issueSession({
      userId: user._id.toString(),
      role: user.role,
      isSellerVerified: user.sellerProfile.isSellerVerified,
      deviceId
    });

    const nextRoute = this.computeNextRoute(user, requiresPinVerification, dto.returnTo);

    return {
      tokens,
      body: {
        isNewUser,
        requiresPinVerification,
        nextRoute,
        user: toAuthUserDto(user)
      }
    };
  }

  private computeNextRoute(user: IUser, requiresPin: boolean, returnTo?: string): string {
    if (requiresPin) return '/auth/verify-pin';
    if (user.sellerProfile.isSellerVerified) return '/seller/dashboard';
    if (returnTo === 'sell' || returnTo === '/seller/kyc') return '/seller/kyc';
    return '/';
  }

  async refresh(rawRefreshToken: string | undefined): Promise<{
    tokens: { accessToken: string; refreshToken: string };
    expiresInSeconds: number;
  }> {
    if (!rawRefreshToken) {
      throw AppError.unauthorized(
        'Refresh token cookie is missing.',
        ERROR_CODES.REFRESH_TOKEN_EXPIRED
      );
    }

    const rotated = await rotateRefreshToken(rawRefreshToken);
    return {
      tokens: {
        accessToken: rotated.accessToken,
        refreshToken: rotated.refreshToken
      },
      expiresInSeconds: config.JWT_ACCESS_TTL
    };
  }

  async logout(
    userId: string,
    allDevices: boolean,
    rawRefreshToken: string | undefined
  ): Promise<{ loggedOut: true }> {
    if (allDevices) {
      await revokeAllUserSessions(userId);
    } else if (rawRefreshToken) {
      await revokeSingleRefreshToken(rawRefreshToken);
    }
    return { loggedOut: true };
  }

  async verifyPin(
    userId: string,
    deviceId: string,
    pin: string
  ): Promise<{ deviceTrusted: true; verifiedAt: string }> {
    const redis = getRedis();
    const lockTtl = await redis.ttl(`pin_lock:${userId}`);
    if (lockTtl > 0) {
      throw AppError.rateLimited(
        'Too many incorrect PIN attempts. Locked for 1 hour.',
        lockTtl
      );
    }

    const user = await User.findById(userId).select('+accountPinHash');
    if (!user || user.status !== 'active') {
      throw AppError.forbidden(
        'Account is not active.',
        ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED
      );
    }

    if (user.accountPinHash) {
      const valid = await verifyPinHash(pin, user.accountPinHash);
      if (!valid) {
        const attempts = await redis.incr(`pin_attempts:${userId}`);
        await redis.expire(`pin_attempts:${userId}`, 3600);
        if (attempts >= 5) {
          await redis.del(`pin_attempts:${userId}`);
          await redis.set(`pin_lock:${userId}`, '1', 'EX', 3600);
          throw AppError.rateLimited(
            'Too many incorrect PIN attempts. PIN verification locked for 1 hour.',
            3600
          );
        }
        throw AppError.badRequest(
          'Invalid security PIN.',
          ERROR_CODES.PIN_VERIFICATION_REQUIRED,
          [
            {
              field: 'pin',
              code: 'PIN_MISMATCH',
              message: 'Incorrect security PIN.',
              remainingAttempts: 5 - attempts
            }
          ]
        );
      }
    }

    await redis.del(`pin_required:${userId}:${deviceId}`, `pin_attempts:${userId}`);
    if (!user.deviceIds.includes(deviceId)) {
      user.deviceIds = [...user.deviceIds, deviceId].slice(-10);
      await user.save();
    }

    return {
      deviceTrusted: true,
      verifiedAt: new Date().toISOString()
    };
  }

  async phoneMigration(
    callerUserId: string,
    dto: PhoneMigrationDto,
    deviceId: string
  ): Promise<{
    tokens: { accessToken: string; refreshToken: string };
    data: {
      migratedUserId: string;
      newPhoneNumber: string;
      oldSessionsRevoked: boolean;
    };
  }> {
    const rl = await checkSlidingWindows([
      {
        key: `rl:phone_migration:${callerUserId}`,
        limit: 3,
        windowSec: 86_400
      }
    ]);
    if (!rl.allowed) {
      throw AppError.rateLimited(
        'Too many phone migration attempts. Please try again tomorrow.',
        rl.retryAfterSeconds
      );
    }

    const caller = await User.findById(callerUserId);
    if (!caller || caller.status !== 'active') {
      throw AppError.forbidden('Account is not active.', ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED);
    }
    if (caller.sellerProfile.isSellerVerified) {
      throw AppError.conflict(
        'Current phone number already belongs to a verified seller account.'
      );
    }

    const oldUser = await User.findOne({ phoneNumber: dto.oldPhoneNumber });
    if (!oldUser || oldUser.status !== 'active' || !oldUser.sellerProfile.isSellerVerified) {
      throw AppError.notFound('Verified account for the old phone number was not found.');
    }

    if (oldUser._id.toString() === caller._id.toString()) {
      throw AppError.badRequest('Old phone number cannot be the same as the new phone number.');
    }

    const oldKyc = await IdentityVerification.findOne({
      userId: oldUser._id,
      status: 'verified',
      supersededAt: null
    })
      .select('+canonicalNidHash')
      .sort({ verifiedAt: -1 });

    if (!oldKyc) {
      throw AppError.forbidden('No verified identity record found for account recovery.');
    }

    // Verify selfie blob exists in private storage and run KYC identity + face verification
    const storage = getStorage();
    if (!dto.selfieKey.startsWith(`kyc/${callerUserId}/`)) {
      throw AppError.badRequest('Invalid recovery selfie storage key.');
    }
    const selfieMeta = await storage.headObject(config.R2_PRIVATE_BUCKET, dto.selfieKey);
    if (!selfieMeta) {
      throw AppError.badRequest('Recovery selfie was not uploaded to private storage.');
    }

    let nidResult;
    try {
      nidResult = await getPorichoyVerifyBreaker().fire({
        nidNumber: dto.nidNumber,
        dob: dto.dob,
        fullName: oldUser.sellerProfile.displayName ?? ''
      });
    } catch {
      throw AppError.fromCode(
        ERROR_CODES.EXTERNAL_PROVIDER_DEGRADED,
        'National ID service is temporarily unavailable for phone migration. Please try again shortly.',
        undefined,
        60
      );
    }

    if (!nidResult.matched || nidResult.isDeceased) {
      throw AppError.forbidden('Identity verification did not match our records.');
    }

    const computedNidHash = hmacSha256(config.NID_HMAC_SECRET, nidResult.canonicalSmartNid);
    if (!constantTimeEqual(computedNidHash, oldKyc.canonicalNidHash)) {
      throw AppError.forbidden('Provided NID does not match the registered verified seller.');
    }

    const selfieBuffer = await storage.getObject(config.R2_PRIVATE_BUCKET, dto.selfieKey);
    const faceResult = await getKycProvider().matchFace({
      selfie: selfieBuffer,
      nidPhotoRef: nidResult.nidPhotoRef
    });
    if (faceResult.score < LIMITS.KYC_AUTO_APPROVE_SCORE) {
      throw AppError.forbidden('Live selfie liveness check failed against the NID photo.');
    }

    const newPhone = caller.phoneNumber;
    const oldUserId = oldUser._id.toString();

    await withTransaction(async (session) => {
      const now = new Date();
      // Free the unique phoneNumber on the temporary new-number account before reassigning
      await User.updateOne(
        { _id: caller._id },
        {
          $set: {
            phoneNumber: `migrated:${callerUserId}:${now.getTime()}`,
            status: 'deleted',
            deletedAt: now
          }
        },
        { session, runValidators: false }
      );

      await User.updateOne(
        { _id: oldUser._id },
        {
          $set: {
            phoneNumber: newPhone,
            lastActiveAt: now,
            deviceIds: [deviceId]
          }
        },
        { session }
      );
    });

    await revokeAllUserSessions(callerUserId);
    await revokeAllUserSessions(oldUserId);

    await notificationService.notify(
      oldUser._id,
      'SECURITY_ALERT',
      {
        title: 'Phone Number Migrated',
        body: 'Your verified seller account phone number was successfully updated.',
        data: { action: 'PHONE_MIGRATION' }
      },
      ['in_app', 'push', 'sms']
    );

    logger.info(
      {
        stream: 'security_events',
        event: 'PHONE_MIGRATION_COMPLETED',
        migratedUserId: oldUserId,
        retiredTempUserId: callerUserId
      },
      'Completed verified seller phone migration'
    );

    // Issue fresh cookies for the migrated account so caller continues seamlessly
    const freshTokens = await issueSession({
      userId: oldUserId,
      role: oldUser.role,
      isSellerVerified: oldUser.sellerProfile.isSellerVerified,
      deviceId
    });

    return {
      tokens: freshTokens,
      data: {
        migratedUserId: oldUserId,
        newPhoneNumber: newPhone,
        oldSessionsRevoked: true
      }
    };
  }
}

export const authService = new AuthService();
