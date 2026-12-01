import type { SellerDashboardQueryDto } from '@becha-kena/shared';
import type { Request, Response } from 'express';

import { dealService } from '../../services/deal.service.js';
import { AppError } from '../../utils/AppError.js';
import { ok } from '../../utils/response.js';

export const getSellerDashboardController = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const query = req.query as unknown as SellerDashboardQueryDto;
  const result = await dealService.getSellerDashboard(req.user.id, query);
  ok(res, result.data, result.meta);
};
