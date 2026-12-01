import type { AppealUploadUrlsDto, CreateAppealDto } from '@becha-kena/shared';
import type { Request, Response } from 'express';

import { appealService } from '../../services/appeal.service.js';
import { created, ok } from '../../utils/response.js';

export const createAppealUploadUrlsController = async (
  req: Request,
  res: Response
): Promise<void> => {
  const dto = req.body as AppealUploadUrlsDto;
  const data = await appealService.createUploadUrls(dto);
  ok(res, data);
};

export const createAppealController = async (req: Request, res: Response): Promise<void> => {
  const dto = req.body as CreateAppealDto;
  const data = await appealService.submitAppeal(dto);
  created(res, data);
};
