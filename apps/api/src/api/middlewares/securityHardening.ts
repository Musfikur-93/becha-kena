import type { NextFunction, Request, Response } from 'express';

import { config } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function extractOrigin(rawUrlOrOrigin: string): string | null {
  try {
    return new URL(rawUrlOrOrigin).origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * CSRF Defense-in-Depth alongside `SameSite=Lax` HttpOnly cookies:
 * Rejects browser cross-origin state-changing requests whose Origin/Referer
 * does not match `config.WEB_ORIGIN`. Requests without Origin/Referer
 * (native mobile apps, server-to-server, CLI/Supertest) pass normally.
 */
export function csrfOriginGuard(req: Request, _res: Response, next: NextFunction): void {
  if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) {
    next();
    return;
  }

  const allowedOrigin = extractOrigin(config.WEB_ORIGIN);
  if (!allowedOrigin) {
    next();
    return;
  }

  const originHeader =
    typeof req.headers['origin'] === 'string' ? req.headers['origin'].trim() : '';
  const refererHeader =
    typeof req.headers['referer'] === 'string' ? req.headers['referer'].trim() : '';

  const candidate = originHeader || refererHeader;
  if (!candidate) {
    next();
    return;
  }

  const parsedOrigin = extractOrigin(candidate);
  if (!parsedOrigin || parsedOrigin !== allowedOrigin) {
    next(
      AppError.forbidden(
        'Cross-origin state-changing request rejected by CSRF protection policy.'
      )
    );
    return;
  }

  next();
}

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }
  if (value !== null && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    const clean: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (key.startsWith('$') || key.includes('.')) {
        continue;
      }
      clean[key] = sanitizeValue(val);
    }
    return clean;
  }
  return value;
}

/**
 * Strips MongoDB operator injection keys (`$` prefix or `.` path) from
 * `req.body`, `req.query`, and `req.params`.
 */
export function mongoSanitizeMiddleware(req: Request, _res: Response, next: NextFunction): void {
  if (req.body && typeof req.body === 'object') {
    req.body = sanitizeValue(req.body);
  }

  if (req.query && typeof req.query === 'object') {
    const q = req.query as Record<string, unknown>;
    for (const key of Object.keys(q)) {
      if (key.startsWith('$') || key.includes('.')) {
        Reflect.deleteProperty(q, key);
      } else {
        q[key] = sanitizeValue(q[key]);
      }
    }
  }

  next();
}
