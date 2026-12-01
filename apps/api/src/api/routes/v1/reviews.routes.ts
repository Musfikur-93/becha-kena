import { objectIdSchema, updateReviewSchema } from '@becha-kena/shared';
import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import { updateReviewController } from '../../controllers/reviews.controller.js';
import { guards } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';

export function createReviewsRouter(): Router {
  const router = Router();
  const idParamSchema = z.object({ id: objectIdSchema });

  router.patch(
    '/:id',
    ...guards.user,
    validate({ params: idParamSchema, body: updateReviewSchema }),
    asyncHandler(updateReviewController)
  );

  return router;
}
