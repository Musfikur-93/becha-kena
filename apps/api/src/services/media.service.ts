import { ERROR_CODES, LIMITS, type MediaPurpose } from '@becha-kena/shared';

import { processImageToWebp } from '../adapters/image/sharpPipeline.js';
import { getStorage } from '../adapters/storage/index.js';
import { config } from '../config/env.js';
import { QUEUE_NAMES, getQueueProducer } from '../jobs/queues.js';
import { ListingImage } from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import {
  buildAvatarKey,
  buildChatMediaKey,
  buildListingPhotoKey,
  publicUrl
} from '../utils/storageKeys.js';

export interface UploadPhotoInput {
  userId: string;
  isSellerVerified: boolean;
  buffer: Buffer;
  purpose: MediaPurpose;
  sortOrder?: number;
  threadId?: string;
}

export class MediaService {
  async uploadPhoto(input: UploadPhotoInput) {
    const maxBytes =
      input.purpose === 'LISTING_PHOTO'
        ? LIMITS.IMAGE_RAW_MAX_BYTES
        : LIMITS.CHAT_IMAGE_MAX_BYTES;

    if (input.buffer.length === 0) {
      throw AppError.badRequest('Uploaded file is empty.', ERROR_CODES.INVALID_IMAGE_FORMAT);
    }

    if (input.buffer.length > maxBytes) {
      const maxMb = Math.round(maxBytes / (1024 * 1024));
      throw AppError.badRequest(
        `File exceeds maximum raw size of ${maxMb}MB for ${input.purpose}.`,
        ERROR_CODES.INVALID_IMAGE_FORMAT
      );
    }

    if (input.purpose === 'LISTING_PHOTO' && !input.isSellerVerified) {
      throw AppError.forbidden(
        'Porichoy NID e-KYC verification is required to upload listing photos.',
        ERROR_CODES.FORBIDDEN_KYC_REQUIRED
      );
    }

    const processed = await processImageToWebp(input.buffer);

    let r2Key: string;
    if (input.purpose === 'LISTING_PHOTO') {
      r2Key = buildListingPhotoKey(input.userId);
    } else if (input.purpose === 'CHAT_ATTACHMENT') {
      r2Key = buildChatMediaKey(input.threadId ?? input.userId);
    } else {
      r2Key = buildAvatarKey(input.userId);
    }

    const storage = getStorage();
    await storage.putObject(config.R2_PUBLIC_BUCKET, r2Key, processed.buffer, 'image/webp', {
      cacheControl: 'public, max-age=31536000, immutable'
    });

    const cdnUrl = publicUrl(r2Key);
    const sortOrder = input.sortOrder ?? 0;

    if (input.purpose === 'LISTING_PHOTO') {
      const imageDoc = await ListingImage.create({
        listingId: null,
        uploadedBy: input.userId,
        r2Key,
        cdnUrl,
        sortOrder,
        mimeType: 'image/webp',
        sizeBytes: processed.sizeBytes,
        exifStripped: true,
        ocrChecked: false,
        ocrFlagged: false
      });

      await getQueueProducer().enqueue(QUEUE_NAMES.IMAGE_OCR_SCAN, 'scan-listing-image-ocr', {
        imageId: imageDoc._id.toString()
      });

      return {
        imageId: imageDoc._id.toString(),
        r2Key,
        cdnUrl,
        mimeType: 'image/webp' as const,
        sizeBytes: processed.sizeBytes,
        exifStripped: true,
        sortOrder
      };
    }

    return {
      r2Key,
      cdnUrl,
      mimeType: 'image/webp' as const,
      sizeBytes: processed.sizeBytes,
      exifStripped: true
    };
  }
}

export const mediaService = new MediaService();
