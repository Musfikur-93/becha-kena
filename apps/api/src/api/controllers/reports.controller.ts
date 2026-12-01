import type { CreateReportDto } from '@becha-kena/shared';
import type { Request, Response } from 'express';

import { reportService } from '../../services/report.service.js';
import { AppError } from '../../utils/AppError.js';
import { created } from '../../utils/response.js';

export const createReportController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const dto = req.body as CreateReportDto;
  const data = await reportService.createReport(req.user.id, dto);
  created(res, data);
};
