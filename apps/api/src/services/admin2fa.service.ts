import { ERROR_CODES } from '@becha-kena/shared';
import { generateSecret, generateSync, generateURI, verifySync } from 'otplib';
import QRCode from 'qrcode';

import { config } from '../config/env.js';
import { getRedis } from '../config/redis.js';
import { AdminTwoFactorSecret, User } from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import { decryptAesGcm, encryptAesGcm } from '../utils/crypto.js';

import { auditService } from './audit.service.js';

const TOTP_ISSUER = 'Becha-Kena Admin';
const TOTP_REPLAY_TTL_SECONDS = 90;

export function generateTotpCode(base32Secret: string): string {
  return generateSync({ secret: base32Secret });
}

export async function verifyAndConsumeTotpCode(
  userId: string,
  base32Secret: string,
  code: string
): Promise<boolean> {
  if (!/^\d{6}$/.test(code)) {
    return false;
  }

  let valid = false;
  try {
    const res = verifySync({
      token: code,
      secret: base32Secret,
      epochTolerance: 30 // window ±1 (30s step)
    });
    valid = res.valid;
  } catch {
    return false;
  }

  if (!valid) {
    return false;
  }

  // Replay protection: each accepted 6-digit code may be used strictly once within 90s
  const replayKey = `totp_used:${userId}:${code}`;
  const acquired = await getRedis().set(
    replayKey,
    '1',
    'EX',
    TOTP_REPLAY_TTL_SECONDS,
    'NX'
  );
  return acquired === 'OK';
}

export class Admin2faService {
  async enroll(adminUserId: string, ipAddress?: string, userAgent?: string | null) {
    const adminUser = await User.findById(adminUserId).select('phoneNumber role status').lean();
    if (!adminUser || adminUser.status !== 'active') {
      throw AppError.forbidden(
        'Staff account is not active.',
        ERROR_CODES.ACCOUNT_SUSPENDED_OR_BANNED
      );
    }

    const existing = await AdminTwoFactorSecret.findOne({ userId: adminUser._id }).lean();
    if (existing?.enabledAt) {
      throw AppError.conflict(
        'Admin 2FA is already enrolled for this account.',
        ERROR_CODES.DUPLICATE_SUBMISSION
      );
    }

    const rawSecret = generateSecret();
    const secretEncrypted = encryptAesGcm(rawSecret, config.TOTP_ENC_KEY);

    await AdminTwoFactorSecret.findOneAndUpdate(
      { userId: adminUser._id },
      {
        $set: {
          secretEncrypted,
          enabledAt: null,
          recognizedDeviceIds: []
        }
      },
      { upsert: true, new: true }
    );

    const otpauthUri = generateURI({
      issuer: TOTP_ISSUER,
      label: adminUser.phoneNumber,
      secret: rawSecret
    });
    const qrDataUrl = await QRCode.toDataURL(otpauthUri);

    await auditService.log({
      adminId: adminUser._id,
      action: 'ADMIN_2FA_ENROLL_INIT',
      targetType: 'USER',
      targetId: adminUser._id,
      details: { role: adminUser.role },
      ipAddress,
      userAgent
    });

    return {
      otpauthUri,
      qrDataUrl
    };
  }

  async confirm(
    adminUserId: string,
    code: string,
    deviceId?: string,
    ipAddress?: string,
    userAgent?: string | null
  ) {
    const secretDoc = await AdminTwoFactorSecret.findOne({ userId: adminUserId }).select(
      '+secretEncrypted'
    );
    if (!secretDoc) {
      throw AppError.notFound('2FA enrollment not initialized. Call /admin/2fa/enroll first.');
    }
    if (secretDoc.enabledAt) {
      throw AppError.conflict(
        'Admin 2FA is already confirmed and active.',
        ERROR_CODES.DUPLICATE_SUBMISSION
      );
    }

    const rawSecret = decryptAesGcm(secretDoc.secretEncrypted, config.TOTP_ENC_KEY);
    const ok = await verifyAndConsumeTotpCode(adminUserId, rawSecret, code);
    if (!ok) {
      throw AppError.forbidden(
        'Invalid or replayed 6-digit TOTP code.',
        ERROR_CODES.ADMIN_2FA_INVALID
      );
    }

    const now = new Date();
    secretDoc.enabledAt = now;
    secretDoc.lastUsedAt = now;
    if (deviceId && !secretDoc.recognizedDeviceIds.includes(deviceId)) {
      secretDoc.recognizedDeviceIds.push(deviceId);
    }
    await secretDoc.save();

    await auditService.log({
      adminId: adminUserId,
      action: 'ADMIN_2FA_CONFIRMED',
      targetType: 'USER',
      targetId: adminUserId,
      details: { deviceRecognized: Boolean(deviceId) },
      ipAddress,
      userAgent
    });

    return {
      enabled: true,
      enabledAt: now.toISOString()
    };
  }
}

export const admin2faService = new Admin2faService();
