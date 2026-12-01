import crypto from 'node:crypto';

import { ERROR_CODES, LIMITS, type OtpIntent } from '@becha-kena/shared';

import { getSmsService } from '../adapters/sms/index.js';
import { checkSlidingWindows, ipSubnet24 } from '../api/middlewares/rateLimit.js';
import { config } from '../config/env.js';
import { getRedis } from '../config/redis.js';
import { AppError } from '../utils/AppError.js';
import { constantTimeEqual, hmacSha256 } from '../utils/crypto.js';

export class OtpService {
  async requestOtp(
    phoneNumber: string,
    _intent: OtpIntent,
    ip: string | undefined,
    deviceId: string
  ): Promise<{
    phoneNumber: string;
    expiresInSeconds: number;
    resendCooldownSeconds: number;
  }> {
    const redis = getRedis();

    const isBlacklistedDevice = await redis.sismember('blacklisted_devices', deviceId);
    if (isBlacklistedDevice) {
      throw AppError.forbidden(
        'This device has been blocked due to policy violations.',
        ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED
      );
    }

    const lockTtl = await redis.ttl(`otp_lock:${phoneNumber}`);
    if (lockTtl > 0) {
      throw AppError.rateLimited(
        'OTP verification is temporarily locked after too many wrong attempts.',
        lockTtl
      );
    }

    const cooldownTtl = await redis.ttl(`otp_cooldown:${phoneNumber}`);
    if (cooldownTtl > 0) {
      throw AppError.rateLimited(
        `Please wait ${cooldownTtl} seconds before requesting another OTP.`,
        cooldownTtl
      );
    }

    const rl = await checkSlidingWindows([
      {
        key: `rl:otp:phone:${phoneNumber}`,
        limit: LIMITS.OTP_MAX_PER_HOUR_PHONE,
        windowSec: 3600
      },
      {
        key: `rl:otp:ip:${ipSubnet24(ip)}`,
        limit: LIMITS.OTP_MAX_PER_HOUR_IP,
        windowSec: 3600
      },
      {
        key: `rl:otp:device:${deviceId}`,
        limit: LIMITS.OTP_MAX_PER_HOUR_DEVICE,
        windowSec: 3600
      }
    ]);

    if (!rl.allowed) {
      throw AppError.rateLimited(
        'Too many OTP requests. Please try again later.',
        rl.retryAfterSeconds
      );
    }

    const otp = crypto.randomInt(100_000, 1_000_000).toString();
    const otpHash = hmacSha256(config.OTP_HMAC_SECRET, otp);

    await redis.set(`otp:${phoneNumber}`, otpHash, 'EX', LIMITS.OTP_TTL_SECONDS);
    await redis.del(`otp_attempts:${phoneNumber}`);
    await redis.set(
      `otp_cooldown:${phoneNumber}`,
      '1',
      'EX',
      LIMITS.OTP_RESEND_COOLDOWN_SECONDS
    );

    try {
      await getSmsService().send(
        phoneNumber,
        `Your Becha-Kena verification code is ${otp}. Valid for 3 minutes. Do not share this code.`
      );
    } catch (err) {
      // Clear cooldown & OTP if both SMS gateways fail so the user can retry once recovered
      await redis.del(`otp:${phoneNumber}`, `otp_cooldown:${phoneNumber}`);
      throw err;
    }

    return {
      phoneNumber,
      expiresInSeconds: LIMITS.OTP_TTL_SECONDS,
      resendCooldownSeconds: LIMITS.OTP_RESEND_COOLDOWN_SECONDS
    };
  }

  async verifyOtp(phoneNumber: string, otpCode: string): Promise<void> {
    const redis = getRedis();

    const isLocked = await redis.get(`otp_lock:${phoneNumber}`);
    if (isLocked) {
      throw AppError.badRequest(
        'Too many invalid OTP attempts. Verification locked for 1 hour.',
        ERROR_CODES.OTP_INVALID_OR_EXPIRED,
        [
          {
            field: 'otpCode',
            code: 'OTP_LOCKED',
            message: 'Too many invalid OTP attempts. Try again in 1 hour.',
            remainingAttempts: 0
          }
        ]
      );
    }

    const storedHash = await redis.get(`otp:${phoneNumber}`);
    if (!storedHash) {
      throw AppError.badRequest(
        'OTP has expired or was not requested.',
        ERROR_CODES.OTP_INVALID_OR_EXPIRED,
        [
          {
            field: 'otpCode',
            code: 'OTP_EXPIRED',
            message: 'OTP is expired or invalid.'
          }
        ]
      );
    }

    const candidateHash = hmacSha256(config.OTP_HMAC_SECRET, otpCode);
    if (!constantTimeEqual(candidateHash, storedHash)) {
      const attempts = await redis.incr(`otp_attempts:${phoneNumber}`);
      await redis.expire(`otp_attempts:${phoneNumber}`, 3600);

      if (attempts >= LIMITS.OTP_MAX_ATTEMPTS) {
        await redis.del(`otp:${phoneNumber}`, `otp_attempts:${phoneNumber}`);
        await redis.set(`otp_lock:${phoneNumber}`, '1', 'EX', 3600);
        throw AppError.badRequest(
          'Maximum OTP attempts exceeded. Locked for 1 hour.',
          ERROR_CODES.OTP_INVALID_OR_EXPIRED,
          [
            {
              field: 'otpCode',
              code: 'OTP_LOCKED',
              message: 'Maximum OTP attempts exceeded. Locked for 1 hour.',
              remainingAttempts: 0
            }
          ]
        );
      }

      const remainingAttempts = LIMITS.OTP_MAX_ATTEMPTS - attempts;
      throw AppError.badRequest(
        `Invalid OTP code. ${remainingAttempts} attempt(s) remaining.`,
        ERROR_CODES.OTP_INVALID_OR_EXPIRED,
        [
          {
            field: 'otpCode',
            code: 'OTP_MISMATCH',
            message: `Invalid OTP code. ${remainingAttempts} attempt(s) remaining.`,
            remainingAttempts
          }
        ]
      );
    }

    await redis.del(
      `otp:${phoneNumber}`,
      `otp_attempts:${phoneNumber}`,
      `otp_cooldown:${phoneNumber}`
    );
  }
}

export const otpService = new OtpService();
