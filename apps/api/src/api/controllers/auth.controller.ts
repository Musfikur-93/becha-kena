import type {
  LogoutDto,
  OtpRequestDto,
  OtpVerifyDto,
  PhoneMigrationDto,
  PinVerifyDto
} from '@becha-kena/shared';
import type { Request, Response } from 'express';

import { authService } from '../../services/auth.service.js';
import { otpService } from '../../services/otp.service.js';
import {
  REFRESH_COOKIE_NAME,
  clearAuthCookies,
  setAuthCookies
} from '../../services/token.service.js';
import { AppError } from '../../utils/AppError.js';
import { ok } from '../../utils/response.js';

export const requestOtpController = async (req: Request, res: Response): Promise<void> => {
  const dto = req.body as OtpRequestDto;
  const deviceId = req.deviceId ?? (req.headers['x-device-id'] as string);
  const data = await otpService.requestOtp(dto.phoneNumber, dto.intent, req.ip, deviceId);
  ok(res, data);
};

export const verifyOtpController = async (req: Request, res: Response): Promise<void> => {
  const dto = req.body as OtpVerifyDto;
  const deviceId = req.deviceId ?? (req.headers['x-device-id'] as string);
  const result = await authService.verifyOtpAndLogin(dto, deviceId, req.ip);
  setAuthCookies(res, result.tokens);
  ok(res, result.body);
};

export const refreshTokenController = async (req: Request, res: Response): Promise<void> => {
  const rawRefresh = req.cookies?.[REFRESH_COOKIE_NAME] as string | undefined;
  const result = await authService.refresh(rawRefresh);
  setAuthCookies(res, result.tokens);
  ok(res, { expiresInSeconds: result.expiresInSeconds });
};

export const logoutController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const dto = req.body as LogoutDto;
  const rawRefresh = req.cookies?.[REFRESH_COOKIE_NAME] as string | undefined;
  const data = await authService.logout(req.user.id, dto.allDevices, rawRefresh);
  clearAuthCookies(res);
  ok(res, data);
};

export const verifyPinController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const dto = req.body as PinVerifyDto;
  const headerDevice =
    typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'].trim() : undefined;
  const deviceId = req.deviceId ?? headerDevice ?? req.user.deviceId ?? 'unknown';
  const data = await authService.verifyPin(req.user.id, deviceId, dto.pin);
  ok(res, data);
};

export const phoneMigrationController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const dto = req.body as PhoneMigrationDto;
  const headerDevice =
    typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'].trim() : undefined;
  const deviceId = req.deviceId ?? headerDevice ?? req.user.deviceId ?? 'unknown';
  const result = await authService.phoneMigration(req.user.id, dto, deviceId);
  setAuthCookies(res, result.tokens);
  ok(res, result.data);
};
