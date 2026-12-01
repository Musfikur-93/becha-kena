import { sellerDashboardQuerySchema } from '@becha-kena/shared';
import { Router } from 'express';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import { getSellerDashboardController } from '../../controllers/seller.controller.js';
import { guards, requirePinIfDormant } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';

export function createSellerRouter(): Router {
  const router = Router();

  router.get(
    '/dashboard',
    ...guards.verifiedSeller,
    requirePinIfDormant,
    validate({ query: sellerDashboardQuerySchema }),
    asyncHandler(getSellerDashboardController)
  );

  return router;
}
