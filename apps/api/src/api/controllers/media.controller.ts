import { ERROR_CODES, MEDIA_PURPOSES, type MediaPurpose } from '@becha-kena/shared';
import type { Request, Response } from 'express';

import { mediaService } from '../../services/media.service.js';
import { AppError } from '../../utils/AppError.js';
import { ok } from '../../utils/response.js';

export const uploadPhotoController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();

  if (!req.file) {
    throw AppError.badRequest(
      'Image file field "file" is required.',
      ERROR_CODES.INVALID_IMAGE_FORMAT
    );
  }

  const rawPurpose =
    typeof req.body?.purpose === 'string' ? req.body.purpose.trim() : 'LISTING_PHOTO';
  if (!(MEDIA_PURPOSES as readonly string[]).includes(rawPurpose)) {
    throw AppError.badRequest(
      `Invalid purpose. Must be one of: ${MEDIA_PURPOSES.join(', ')}.`,
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const rawSort = req.body?.sortOrder;
  const sortOrder = rawSort !== undefined ? Number(rawSort) : 0;
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9) {
    throw AppError.badRequest(
      'sortOrder must be an integer between 0 and 9.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const threadId =
    typeof req.body?.threadId === 'string' ? req.body.threadId.trim() : undefined;

  const data = await mediaService.uploadPhoto({
    userId: req.user.id,
    isSellerVerified: req.user.isSellerVerified,
    buffer: req.file.buffer,
    purpose: rawPurpose as MediaPurpose,
    sortOrder,
    threadId
  });

  ok(res, data, undefined, 201);
};
