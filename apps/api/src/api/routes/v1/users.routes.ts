import {
  deleteAccountSchema,
  listReviewsQuerySchema,
  objectIdSchema,
  updateProfileSchema
} from '@becha-kena/shared';
import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import { listSellerReviewsController } from '../../controllers/reviews.controller.js';
import {
  deleteMeController,
  getMeController,
  getPublicProfileController,
  updateMeController
} from '../../controllers/users.controller.js';
import { guards } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';

export function createUsersRouter(): Router {
  const router = Router();

  router.get('/me', ...guards.user, asyncHandler(getMeController));

  router.patch(
    '/me',
    ...guards.user,
    validate({ body: updateProfileSchema }),
    asyncHandler(updateMeController)
  );

  router.get(
    '/:id/public-profile',
    validate({ params: z.object({ id: objectIdSchema }) }),
    asyncHandler(getPublicProfileController)
  );

  router.get(
    '/:id/reviews',
    validate({ params: z.object({ id: objectIdSchema }), query: listReviewsQuerySchema }),
    asyncHandler(listSellerReviewsController)
  );

  router.delete(
    '/me',
    ...guards.user,
    validate({ body: deleteAccountSchema }),
    asyncHandler(deleteMeController)
  );

  return router;
}
