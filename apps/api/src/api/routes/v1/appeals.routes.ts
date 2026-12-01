import { appealUploadUrlsSchema, createAppealSchema } from '@becha-kena/shared';
import { Router } from 'express';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import {
  createAppealController,
  createAppealUploadUrlsController
} from '../../controllers/appeals.controller.js';
import { requireTurnstile } from '../../middlewares/turnstile.js';
import { validate } from '../../middlewares/validate.js';

export function createAppealsRouter(): Router {
  const router = Router();

  router.post(
    '/upload-urls',
    requireTurnstile,
    validate({ body: appealUploadUrlsSchema }),
    asyncHandler(createAppealUploadUrlsController)
  );

  router.post(
    '/',
    requireTurnstile,
    validate({ body: createAppealSchema }),
    asyncHandler(createAppealController)
  );

  return router;
}
