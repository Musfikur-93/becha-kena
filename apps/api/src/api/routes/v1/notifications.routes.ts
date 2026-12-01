import { listNotificationsQuerySchema, objectIdSchema } from '@becha-kena/shared';
import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import {
  listNotificationsController,
  markAllNotificationsReadController,
  markNotificationReadController
} from '../../controllers/notifications.controller.js';
import { guards } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';

export function createNotificationsRouter(): Router {
  const router = Router();
  const idParamSchema = z.object({ id: objectIdSchema });

  router.get(
    '/',
    ...guards.user,
    validate({ query: listNotificationsQuerySchema }),
    asyncHandler(listNotificationsController)
  );

  router.patch(
    '/:id/read',
    ...guards.user,
    validate({ params: idParamSchema }),
    asyncHandler(markNotificationReadController)
  );

  router.post(
    '/read-all',
    ...guards.user,
    asyncHandler(markAllNotificationsReadController)
  );

  return router;
}
