import { createReportSchema } from '@becha-kena/shared';
import { Router } from 'express';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import { createReportController } from '../../controllers/reports.controller.js';
import { guards } from '../../middlewares/auth.js';
import { rateLimit } from '../../middlewares/rateLimit.js';
import { validate } from '../../middlewares/validate.js';

export function createReportsRouter(): Router {
  const router = Router();

  router.post(
    '/',
    ...guards.user,
    rateLimit({
      dimensions: (req) => [
        { key: `rl:reports:user:${req.user?.id ?? 'anon'}`, limit: 10, windowSec: 3600 }
      ],
      message: 'You have submitted too many reports recently. Please wait before submitting another.'
    }),
    validate({ body: createReportSchema }),
    asyncHandler(createReportController)
  );

  return router;
}
