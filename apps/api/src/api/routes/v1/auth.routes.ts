import {
  logoutSchema,
  otpRequestSchema,
  otpVerifySchema,
  phoneMigrationSchema,
  pinVerifySchema
} from '@becha-kena/shared';
import { Router } from 'express';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import {
  logoutController,
  phoneMigrationController,
  refreshTokenController,
  requestOtpController,
  verifyOtpController,
  verifyPinController
} from '../../controllers/auth.controller.js';
import { guards } from '../../middlewares/auth.js';
import { requireDeviceId } from '../../middlewares/deviceId.js';
import { requireTurnstile } from '../../middlewares/turnstile.js';
import { validate } from '../../middlewares/validate.js';

export function createAuthRouter(): Router {
  const router = Router();

  router.post(
    '/otp/request',
    requireTurnstile,
    requireDeviceId,
    validate({ body: otpRequestSchema }),
    asyncHandler(requestOtpController)
  );

  router.post(
    '/otp/verify',
    requireDeviceId,
    validate({ body: otpVerifySchema }),
    asyncHandler(verifyOtpController)
  );

  router.post('/refresh', asyncHandler(refreshTokenController));

  router.post(
    '/logout',
    ...guards.user,
    validate({ body: logoutSchema }),
    asyncHandler(logoutController)
  );

  router.post(
    '/pin/verify',
    ...guards.user,
    validate({ body: pinVerifySchema }),
    asyncHandler(verifyPinController)
  );

  router.post(
    '/phone-migration',
    ...guards.user,
    validate({ body: phoneMigrationSchema }),
    asyncHandler(phoneMigrationController)
  );

  return router;
}
