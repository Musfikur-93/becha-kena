import {
  kycSubmitSchema,
  kycUpgradeAdultSchema,
  kycUploadUrlsSchema
} from '@becha-kena/shared';
import { Router } from 'express';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import {
  kycStatusController,
  kycSubmitController,
  kycUpgradeAdultController,
  kycUploadUrlsController
} from '../../controllers/kyc.controller.js';
import { guards } from '../../middlewares/auth.js';
import { requireIdempotency } from '../../middlewares/idempotency.js';
import { validate } from '../../middlewares/validate.js';

export function createKycRouter(): Router {
  const router = Router();

  router.post(
    '/upload-urls',
    ...guards.user,
    validate({ body: kycUploadUrlsSchema }),
    asyncHandler(kycUploadUrlsController)
  );

  router.post(
    '/submit',
    ...guards.user,
    requireIdempotency(),
    validate({ body: kycSubmitSchema }),
    asyncHandler(kycSubmitController)
  );

  router.get('/status', ...guards.user, asyncHandler(kycStatusController));

  router.post(
    '/upgrade-adult',
    ...guards.verifiedSeller,
    validate({ body: kycUpgradeAdultSchema }),
    asyncHandler(kycUpgradeAdultController)
  );

  return router;
}
