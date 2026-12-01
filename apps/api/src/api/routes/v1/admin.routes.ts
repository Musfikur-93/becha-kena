import {
  APPEAL_STATUSES,
  adminAppealDecisionSchema,
  adminBanUserSchema,
  adminKycDecisionSchema,
  adminListingModerationDecisionSchema,
  adminReportActionSchema,
  adminReportsQuerySchema,
  adminTotpConfirmSchema,
  adminUpdateCategorySchema,
  adminWarrantExportSchema,
  cursorSchema,
  objectIdSchema
} from '@becha-kena/shared';
import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import {
  banUserController,
  confirmAdmin2faController,
  decideAdminAppealController,
  decideAdminKycController,
  decideListingModerationController,
  enrollAdmin2faController,
  exportWarrantController,
  getAdminKycQueueController,
  getQueueHealthController,
  listAdminAppealsController,
  listAdminReportsController,
  resolveAdminReportController,
  updateAdminCategoryController
} from '../../controllers/admin.controller.js';
import { requireAdminAccess } from '../../middlewares/admin2fa.js';
import { guards } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';

const adminAppealsQuerySchema = z.object({
  status: z.enum(APPEAL_STATUSES).optional(),
  cursor: cursorSchema,
  limit: z.coerce.number().int().min(1).max(50).default(20)
});

export function createAdminRouter(): Router {
  const router = Router();
  const idParamSchema = z.object({ id: objectIdSchema });

  // Staff 2FA bootstrap endpoints (accessible before 2FA is enabled)
  router.post(
    '/2fa/enroll',
    ...guards.moderator,
    asyncHandler(enrollAdmin2faController)
  );

  router.post(
    '/2fa/confirm',
    ...guards.moderator,
    validate({ body: adminTotpConfirmSchema }),
    asyncHandler(confirmAdmin2faController)
  );

  // #40–#41 Manual KYC queue & decision (COMPLIANCE_OFFICER+)
  router.get(
    '/kyc-queue',
    ...requireAdminAccess({ minRole: 'COMPLIANCE_OFFICER' }),
    asyncHandler(getAdminKycQueueController)
  );

  router.post(
    '/kyc/:id/decision',
    ...requireAdminAccess({ minRole: 'COMPLIANCE_OFFICER' }),
    validate({ params: idParamSchema, body: adminKycDecisionSchema }),
    asyncHandler(decideAdminKycController)
  );

  // #42–#43 Moderation reports & escalated listing decisions (MODERATOR+)
  router.get(
    '/reports',
    ...requireAdminAccess({ minRole: 'MODERATOR' }),
    validate({ query: adminReportsQuerySchema }),
    asyncHandler(listAdminReportsController)
  );

  router.patch(
    '/reports/:id',
    ...requireAdminAccess({ minRole: 'MODERATOR' }),
    validate({ params: idParamSchema, body: adminReportActionSchema }),
    asyncHandler(resolveAdminReportController)
  );

  router.post(
    '/listings/:id/moderation-decision',
    ...requireAdminAccess({ minRole: 'MODERATOR' }),
    validate({ params: idParamSchema, body: adminListingModerationDecisionSchema }),
    asyncHandler(decideListingModerationController)
  );

  // #44–#45 Ban appeals queue & decision (COMPLIANCE_OFFICER+)
  router.get(
    '/appeals',
    ...requireAdminAccess({ minRole: 'COMPLIANCE_OFFICER' }),
    validate({ query: adminAppealsQuerySchema }),
    asyncHandler(listAdminAppealsController)
  );

  router.post(
    '/appeals/:id/decision',
    ...requireAdminAccess({ minRole: 'COMPLIANCE_OFFICER' }),
    validate({ params: idParamSchema, body: adminAppealDecisionSchema }),
    asyncHandler(decideAdminAppealController)
  );

  // #46 Global Kill Switch / Permanent Ban (ADMIN_LEAD + fresh TOTP every call)
  router.post(
    '/users/:id/ban',
    ...requireAdminAccess({ minRole: 'ADMIN_LEAD', alwaysRequireTotp: true }),
    validate({ params: idParamSchema, body: adminBanUserSchema }),
    asyncHandler(banUserController)
  );

  // #47 Forensic Legal Warrant Export (ADMIN_LEAD + fresh TOTP every call)
  router.post(
    '/warrant-export',
    ...requireAdminAccess({ minRole: 'ADMIN_LEAD', alwaysRequireTotp: true }),
    validate({ body: adminWarrantExportSchema }),
    asyncHandler(exportWarrantController)
  );

  // #48 BullMQ Queue Health & DLQ Inspector (ADMIN_LEAD)
  router.get(
    '/queue-health',
    ...requireAdminAccess({ minRole: 'ADMIN_LEAD' }),
    asyncHandler(getQueueHealthController)
  );

  // Dynamic category price floor / active state editor (ADMIN_LEAD, FR-CAT-02)
  router.patch(
    '/categories/:id',
    ...requireAdminAccess({ minRole: 'ADMIN_LEAD' }),
    validate({ params: idParamSchema, body: adminUpdateCategorySchema }),
    asyncHandler(updateAdminCategoryController)
  );

  return router;
}
