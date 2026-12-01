import { ERROR_CODES, type StaffRole } from '@becha-kena/shared';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { config } from '../../config/env.js';
import { AdminTwoFactorSecret } from '../../models/index.js';
import { verifyAndConsumeTotpCode } from '../../services/admin2fa.service.js';
import { AppError } from '../../utils/AppError.js';
import { decryptAesGcm } from '../../utils/crypto.js';

import { authenticate, requireStaff } from './auth.js';

function resolveAdminDeviceId(req: Request): string | undefined {
  const headerVal = req.headers['x-device-id'];
  if (typeof headerVal === 'string' && headerVal.trim().length > 0) {
    return headerVal.trim();
  }
  return req.deviceId ?? req.user?.deviceId;
}

/**
 * Enforces staff RBAC + enrolled TOTP 2FA + recognized device check:
 * - Unrecognized devices require a valid X-Admin-TOTP once (then added to recognizedDeviceIds).
 * - High-risk endpoints (`alwaysRequireTotp: true`, e.g. ban & warrant-export) require a fresh
 *   replay-protected X-Admin-TOTP on EVERY call even from recognized devices.
 */
export function requireAdminAccess(options: {
  minRole: StaffRole;
  alwaysRequireTotp?: boolean;
}): RequestHandler[] {
  const verify2faAndDevice: RequestHandler = async (
    req: Request,
    _res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      if (!req.user) {
        throw AppError.unauthorized('Authentication required.');
      }

      const secretDoc = await AdminTwoFactorSecret.findOne({ userId: req.user.id }).select(
        '+secretEncrypted'
      );
      if (!secretDoc || !secretDoc.enabledAt) {
        throw AppError.forbidden(
          'Admin TOTP 2FA must be enrolled and confirmed before accessing admin endpoints.',
          ERROR_CODES.ADMIN_2FA_INVALID
        );
      }

      const deviceId = resolveAdminDeviceId(req);
      const isRecognizedDevice = Boolean(
        deviceId && secretDoc.recognizedDeviceIds.includes(deviceId)
      );
      const rawTotpHeader = req.headers['x-admin-totp'];
      const providedCode =
        typeof rawTotpHeader === 'string' && rawTotpHeader.trim().length > 0
          ? rawTotpHeader.trim()
          : undefined;

      const mustVerifyTotp =
        options.alwaysRequireTotp === true || !isRecognizedDevice || providedCode !== undefined;

      if (mustVerifyTotp) {
        if (!providedCode) {
          throw AppError.forbidden(
            options.alwaysRequireTotp
              ? 'Fresh 6-digit X-Admin-TOTP code is required for this sensitive operation.'
              : '6-digit X-Admin-TOTP code is required on an unrecognized device.',
            ERROR_CODES.ADMIN_2FA_INVALID
          );
        }

        const rawSecret = decryptAesGcm(secretDoc.secretEncrypted, config.TOTP_ENC_KEY);
        const valid = await verifyAndConsumeTotpCode(req.user.id, rawSecret, providedCode);
        if (!valid) {
          throw AppError.forbidden(
            'Invalid, expired, or replayed X-Admin-TOTP code.',
            ERROR_CODES.ADMIN_2FA_INVALID
          );
        }

        const updateOps: Record<string, unknown> = {
          $set: { lastUsedAt: new Date() }
        };
        if (deviceId && !isRecognizedDevice) {
          updateOps['$addToSet'] = { recognizedDeviceIds: deviceId };
        }
        await AdminTwoFactorSecret.updateOne({ _id: secretDoc._id }, updateOps);
      }

      next();
    } catch (err) {
      next(err);
    }
  };

  return [authenticate, requireStaff(options.minRole), verify2faAndDevice];
}
