import {
  confirmPurchaseSchema,
  createListingSchema,
  createReviewSchema,
  markSoldSchema,
  objectIdSchema,
  pdpQuerySchema,
  searchListingsQuerySchema,
  updateListingSchema
} from '@becha-kena/shared';
import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import {
  confirmPurchaseController,
  createListingController,
  deleteListingController,
  getEligibleBuyersController,
  getListingByIdController,
  markSoldController,
  renewListingController,
  revealPhoneController,
  searchListingsController,
  updateListingController
} from '../../controllers/listings.controller.js';
import { createReviewController } from '../../controllers/reviews.controller.js';
import { guards, optionalAuth } from '../../middlewares/auth.js';
import { requireDeviceId } from '../../middlewares/deviceId.js';
import { requireIdempotency } from '../../middlewares/idempotency.js';
import { rateLimit } from '../../middlewares/rateLimit.js';
import { validate } from '../../middlewares/validate.js';

export function createListingsRouter(): Router {
  const router = Router();
  const idParamSchema = z.object({ id: objectIdSchema });

  router.get(
    '/',
    rateLimit({
      dimensions: (req) => [{ key: `rl:search:ip:${req.ip ?? 'unknown'}`, limit: 120, windowSec: 60 }],
      message: 'Search rate limit exceeded. Please wait a moment.'
    }),
    validate({ query: searchListingsQuerySchema }),
    asyncHandler(searchListingsController)
  );

  router.get(
    '/:id',
    optionalAuth,
    validate({ params: idParamSchema, query: pdpQuerySchema }),
    asyncHandler(getListingByIdController)
  );

  router.post(
    '/:id/reveal-phone',
    ...guards.user,
    requireDeviceId,
    validate({ params: idParamSchema }),
    asyncHandler(revealPhoneController)
  );

  router.get(
    '/:id/eligible-buyers',
    ...guards.verifiedSeller,
    validate({ params: idParamSchema }),
    asyncHandler(getEligibleBuyersController)
  );

  router.post(
    '/:id/mark-sold',
    ...guards.verifiedSeller,
    validate({ params: idParamSchema, body: markSoldSchema }),
    asyncHandler(markSoldController)
  );

  router.post(
    '/:id/confirm-purchase',
    ...guards.user,
    validate({ params: idParamSchema, body: confirmPurchaseSchema }),
    asyncHandler(confirmPurchaseController)
  );

  router.post(
    '/:id/reviews',
    ...guards.user,
    validate({ params: idParamSchema, body: createReviewSchema }),
    asyncHandler(createReviewController)
  );

  router.post(
    '/',
    ...guards.verifiedSeller,
    requireDeviceId,
    requireIdempotency(),
    validate({ body: createListingSchema }),
    asyncHandler(createListingController)
  );

  router.patch(
    '/:id',
    ...guards.verifiedSeller,
    validate({ params: idParamSchema, body: updateListingSchema }),
    asyncHandler(updateListingController)
  );

  router.delete(
    '/:id',
    ...guards.verifiedSeller,
    validate({ params: idParamSchema }),
    asyncHandler(deleteListingController)
  );

  router.post(
    '/:id/renew',
    ...guards.verifiedSeller,
    validate({ params: idParamSchema }),
    asyncHandler(renewListingController)
  );

  return router;
}
