import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import { getGeoLocationsController } from '../../controllers/geo.controller.js';
import { validate } from '../../middlewares/validate.js';

export function createGeoRouter(): Router {
  const router = Router();

  router.get(
    '/locations',
    validate({
      query: z.object({
        division: z.string().trim().min(1).max(60).optional(),
        district: z.string().trim().min(1).max(60).optional()
      })
    }),
    asyncHandler(getGeoLocationsController)
  );

  return router;
}
