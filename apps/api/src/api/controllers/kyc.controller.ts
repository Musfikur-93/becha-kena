import type { KycSubmitDto, KycUploadUrlsDto, KycUpgradeAdultDto } from '@becha-kena/shared';
import type { Request, Response } from 'express';

import { kycService } from '../../services/kyc.service.js';
import { AppError } from '../../utils/AppError.js';
import { ok } from '../../utils/response.js';

export const kycUploadUrlsController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const dto = req.body as KycUploadUrlsDto;
  const data = await kycService.createUploadUrls(req.user.id, dto);
  ok(res, data);
};

export const kycSubmitController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const dto = req.body as KycSubmitDto;
  const result = await kycService.submit(req.user.id, dto);
  ok(res, result.data, undefined, result.httpStatus);
};

export const kycStatusController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const data = await kycService.getStatus(req.user.id);
  ok(res, data);
};

export const kycUpgradeAdultController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const dto = req.body as KycUpgradeAdultDto;
  const result = await kycService.upgradeAdult(req.user.id, dto);
  ok(res, result.data, undefined, result.httpStatus);
};
