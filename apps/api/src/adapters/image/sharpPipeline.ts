import { ERROR_CODES, LIMITS } from '@becha-kena/shared';
import { fileTypeFromBuffer } from 'file-type';
import heicConvert from 'heic-convert';
import sharp from 'sharp';

import { AppError } from '../../utils/AppError.js';

const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif'
]);

const QUALITY_STEPS = [80, 70, 60, 50] as const;

export interface ProcessedImageResult {
  buffer: Buffer;
  width: number;
  height: number;
  sizeBytes: number;
  detectedMime: string;
}

export async function detectAllowedImageMime(buffer: Buffer): Promise<string> {
  const detected = await fileTypeFromBuffer(buffer);
  if (!detected || !ALLOWED_IMAGE_MIMES.has(detected.mime)) {
    throw AppError.badRequest(
      'Unsupported or corrupted image file. Only JPEG, PNG, WebP, and HEIC images are permitted.',
      ERROR_CODES.INVALID_IMAGE_FORMAT,
      [
        {
          field: 'file',
          code: 'INVALID_MAGIC_BYTES',
          message: `Detected type '${detected?.mime ?? 'unknown'}' is not an allowed image format.`
        }
      ]
    );
  }
  return detected.mime;
}

async function encodeWebpClean(input: Buffer, quality: number): Promise<Buffer> {
  // Note: NEVER call .withMetadata() — omitting it strips 100% of EXIF GPS & camera tags (SEC-02).
  return sharp(input, { failOn: 'error' })
    .rotate()
    .resize(1200, 1200, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality })
    .toBuffer();
}

export async function processImageToWebp(rawBuffer: Buffer): Promise<ProcessedImageResult> {
  const detectedMime = await detectAllowedImageMime(rawBuffer);

  let workingBuffer = rawBuffer;
  if (detectedMime === 'image/heic' || detectedMime === 'image/heif') {
    try {
      // Probe if native libheif is available in current Sharp binary
      await sharp(workingBuffer, { failOn: 'error' }).metadata();
    } catch {
      const converted = await heicConvert({
        buffer: workingBuffer,
        format: 'JPEG',
        quality: 0.92
      });
      workingBuffer = Buffer.isBuffer(converted)
        ? converted
        : converted instanceof ArrayBuffer
          ? Buffer.from(converted)
          : Buffer.from(converted);
    }
  }

  let outputBuffer: Buffer | null = null;
  for (const quality of QUALITY_STEPS) {
    let candidate: Buffer;
    try {
      candidate = await encodeWebpClean(workingBuffer, quality);
    } catch {
      throw AppError.badRequest(
        'Uploaded image appears corrupted and cannot be processed.',
        ERROR_CODES.INVALID_IMAGE_FORMAT
      );
    }

    if (candidate.length <= LIMITS.WEBP_MAX_BYTES) {
      outputBuffer = candidate;
      break;
    }
  }

  if (!outputBuffer) {
    throw AppError.badRequest(
      'Processed image exceeds maximum 300KB limit even after compression. Please upload a smaller image.',
      ERROR_CODES.INVALID_IMAGE_FORMAT
    );
  }

  const meta = await sharp(outputBuffer).metadata();

  return {
    buffer: outputBuffer,
    width: meta.width ?? 0,
    height: meta.height ?? 0,
    sizeBytes: outputBuffer.length,
    detectedMime
  };
}
