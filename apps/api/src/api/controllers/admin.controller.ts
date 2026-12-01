import type {
  AdminAppealDecisionDto,
  AdminBanUserDto,
  AdminKycDecisionDto,
  AdminListingModerationDecisionDto,
  AdminReportActionDto,
  AdminReportsQueryDto,
  AdminTotpConfirmDto,
  AdminUpdateCategoryDto,
  AdminWarrantExportDto
} from '@becha-kena/shared';
import type { Request, Response } from 'express';

import { adminService, type AdminRequestContext } from '../../services/admin.service.js';
import { admin2faService } from '../../services/admin2fa.service.js';
import { AppError } from '../../utils/AppError.js';
import { ok } from '../../utils/response.js';

function getAdminCtx(req: Request): AdminRequestContext {
  if (!req.user) {
    throw AppError.unauthorized();
  }
  return {
    adminId: req.user.id,
    adminRole: req.user.role,
    ipAddress: req.ip ?? '127.0.0.1',
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null
  };
}

export const enrollAdmin2faController = async (req: Request, res: Response): Promise<void> => {
  const ctx = getAdminCtx(req);
  const data = await admin2faService.enroll(ctx.adminId, ctx.ipAddress, ctx.userAgent);
  res.setHeader('Cache-Control', 'no-store, private');
  ok(res, data);
};

export const confirmAdmin2faController = async (req: Request, res: Response): Promise<void> => {
  const ctx = getAdminCtx(req);
  const dto = req.body as AdminTotpConfirmDto;
  const rawDev = req.headers['x-device-id'];
  const deviceId =
    typeof rawDev === 'string' && rawDev.trim().length > 0
      ? rawDev.trim()
      : (req.deviceId ?? req.user?.deviceId);
  const data = await admin2faService.confirm(
    ctx.adminId,
    dto.code,
    deviceId,
    ctx.ipAddress,
    ctx.userAgent
  );
  ok(res, data);
};

export const getAdminKycQueueController = async (req: Request, res: Response): Promise<void> => {
  const ctx = getAdminCtx(req);
  const data = await adminService.getKycQueue(ctx);
  res.setHeader('Cache-Control', 'no-store, private');
  ok(res, data);
};

export const decideAdminKycController = async (req: Request, res: Response): Promise<void> => {
  const ctx = getAdminCtx(req);
  const id = req.params['id'] as string;
  const dto = req.body as AdminKycDecisionDto;
  const data = await adminService.decideKyc(ctx, id, dto);
  ok(res, data);
};

export const listAdminReportsController = async (req: Request, res: Response): Promise<void> => {
  const ctx = getAdminCtx(req);
  const query = req.query as unknown as AdminReportsQueryDto;
  const result = await adminService.listReports(ctx, query);
  res.status(200).json({
    success: true,
    data: result.reports,
    escalatedListings: result.escalatedListings,
    meta: result.meta
  });
};

export const resolveAdminReportController = async (req: Request, res: Response): Promise<void> => {
  const ctx = getAdminCtx(req);
  const id = req.params['id'] as string;
  const dto = req.body as AdminReportActionDto;
  const data = await adminService.resolveReport(ctx, id, dto);
  ok(res, data);
};

export const decideListingModerationController = async (
  req: Request,
  res: Response
): Promise<void> => {
  const ctx = getAdminCtx(req);
  const id = req.params['id'] as string;
  const dto = req.body as AdminListingModerationDecisionDto;
  const data = await adminService.decideListingModeration(ctx, id, dto);
  ok(res, data);
};

export const listAdminAppealsController = async (req: Request, res: Response): Promise<void> => {
  const ctx = getAdminCtx(req);
  const query = req.query as unknown as { status?: string; cursor?: string; limit: number };
  const result = await adminService.listAppeals(ctx, query);
  res.setHeader('Cache-Control', 'no-store, private');
  ok(res, result.data, result.meta);
};

export const decideAdminAppealController = async (req: Request, res: Response): Promise<void> => {
  const ctx = getAdminCtx(req);
  const id = req.params['id'] as string;
  const dto = req.body as AdminAppealDecisionDto;
  const data = await adminService.decideAppeal(ctx, id, dto);
  ok(res, data);
};

export const banUserController = async (req: Request, res: Response): Promise<void> => {
  const ctx = getAdminCtx(req);
  const id = req.params['id'] as string;
  const dto = req.body as AdminBanUserDto;
  const data = await adminService.banUser(ctx, id, dto);
  ok(res, data);
};

export const exportWarrantController = async (req: Request, res: Response): Promise<void> => {
  const ctx = getAdminCtx(req);
  const dto = req.body as AdminWarrantExportDto;
  const data = await adminService.exportWarrantBundle(ctx, dto);
  res.setHeader('Cache-Control', 'no-store, private');
  ok(res, data);
};

export const getQueueHealthController = async (req: Request, res: Response): Promise<void> => {
  const ctx = getAdminCtx(req);
  const data = await adminService.getQueueHealth(ctx);
  ok(res, data);
};

export const updateAdminCategoryController = async (req: Request, res: Response): Promise<void> => {
  const ctx = getAdminCtx(req);
  const id = req.params['id'] as string;
  const dto = req.body as AdminUpdateCategoryDto;
  const data = await adminService.updateCategory(ctx, id, dto);
  ok(res, data);
};
