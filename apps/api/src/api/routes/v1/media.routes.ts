import { LIMITS } from '@becha-kena/shared';
import { Router } from 'express';
import multer from 'multer';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import { uploadPhotoController } from '../../controllers/media.controller.js';
import { guards } from '../../middlewares/auth.js';
import { rateLimit } from '../../middlewares/rateLimit.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: LIMITS.IMAGE_RAW_MAX_BYTES,
    files: 1
  }
});

export function createMediaRouter(): Router {
  const router = Router();

  router.post(
    '/upload-photo',
    ...guards.user,
    rateLimit({
      dimensions: (req) => [
        { key: `rl:media:${req.user?.id ?? 'anon'}`, limit: 60, windowSec: 3600 }
      ],
      message: 'Media upload rate limit exceeded (max 60 photos per hour).'
    }),
    upload.single('file'),
    asyncHandler(uploadPhotoController)
  );

  return router;
}
