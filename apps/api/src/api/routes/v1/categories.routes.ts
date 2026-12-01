import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import {
  getCategoryBySlugController,
  listCategoriesController
} from '../../controllers/categories.controller.js';
import { validate } from '../../middlewares/validate.js';

export function createCategoriesRouter(): Router {
  const router = Router();

  router.get('/', asyncHandler(listCategoriesController));

  router.get(
    '/:slug',
    validate({ params: z.object({ slug: z.string().trim().min(1).max(120) }) }),
    asyncHandler(getCategoryBySlugController)
  );

  return router;
}
