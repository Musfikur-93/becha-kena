import { ERROR_CODES, objectIdSchema, type SearchSort } from '@becha-kena/shared';
import { z } from 'zod';

import { AppError } from '../../utils/AppError.js';

import type { DecodedSearchCursor } from './types.js';

const cursorPayloadSchema = z.discriminatedUnion('sort', [
  z.object({
    sort: z.literal('nearest'),
    distanceMeters: z.number().finite().min(0),
    id: objectIdSchema
  }),
  z.object({
    sort: z.literal('newest'),
    createdAt: z.string().datetime(),
    id: objectIdSchema
  }),
  z.object({
    sort: z.literal('price_asc'),
    price: z.number().finite().min(0),
    id: objectIdSchema
  }),
  z.object({
    sort: z.literal('price_desc'),
    price: z.number().finite().min(0),
    id: objectIdSchema
  })
]);

export function encodeSearchCursor(payload: DecodedSearchCursor): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeSearchCursor(
  rawCursor: string,
  expectedSort: SearchSort
): DecodedSearchCursor {
  let decodedJson: unknown;
  try {
    const raw = Buffer.from(rawCursor, 'base64url').toString('utf8');
    decodedJson = JSON.parse(raw);
  } catch {
    throw AppError.badRequest('Invalid pagination cursor.', ERROR_CODES.VALIDATION_ERROR, [
      { field: 'cursor', code: ERROR_CODES.VALIDATION_ERROR, message: 'Malformed cursor.' }
    ]);
  }

  const parsed = cursorPayloadSchema.safeParse(decodedJson);
  if (!parsed.success || parsed.data.sort !== expectedSort) {
    throw AppError.badRequest(
      'Pagination cursor does not match the active sort order.',
      ERROR_CODES.VALIDATION_ERROR,
      [{ field: 'cursor', code: ERROR_CODES.VALIDATION_ERROR, message: 'Invalid cursor.' }]
    );
  }

  return parsed.data;
}
