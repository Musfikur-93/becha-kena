import { ERROR_CODES } from '@becha-kena/shared';
import { Router } from 'express';
import mongoose from 'mongoose';

import { getMongoStatus } from '../../../config/mongo.js';
import { getRedisStatus } from '../../../config/redis.js';
import { AppError } from '../../../utils/AppError.js';
import { ok } from '../../../utils/response.js';
import { API_VERSION } from '../../middlewares/apiVersion.js';

import { createAdminRouter } from './admin.routes.js';
import { createAppealsRouter } from './appeals.routes.js';
import { createAuthRouter } from './auth.routes.js';
import { createCategoriesRouter } from './categories.routes.js';
import { createChatsRouter } from './chats.routes.js';
import { createGeoRouter } from './geo.routes.js';
import { createKycRouter } from './kyc.routes.js';
import { createListingsRouter } from './listings.routes.js';
import { createMediaRouter } from './media.routes.js';
import { createNotificationsRouter } from './notifications.routes.js';
import { createReportsRouter } from './reports.routes.js';
import { createReviewsRouter } from './reviews.routes.js';
import { createSellerRouter } from './seller.routes.js';
import { createUsersRouter } from './users.routes.js';

export function createV1Router(): Router {
  const router = Router();

  router.get('/health', async (_req, res) => {
    const mongo = getMongoStatus();
    const redis = await getRedisStatus();

    ok(res, {
      status: 'ok',
      mongo,
      redis,
      uptime: Math.floor(process.uptime()),
      version: API_VERSION
    });
  });

  router.get('/health/live', (_req, res) => {
    ok(res, {
      status: 'live',
      uptime: Math.floor(process.uptime()),
      version: API_VERSION
    });
  });

  router.get('/health/ready', async (_req, res, next) => {
    let mongoUp = mongoose.connection.readyState === 1;
    if (mongoUp && mongoose.connection.db) {
      try {
        await mongoose.connection.db.admin().ping();
      } catch {
        mongoUp = false;
      }
    }
    const redis = await getRedisStatus();

    if (!mongoUp || redis !== 'up') {
      next(
        new AppError(
          503,
          ERROR_CODES.EXTERNAL_PROVIDER_DEGRADED,
          `Readiness check failed (mongo=${mongoUp ? 'up' : 'down'}, redis=${redis}).`
        )
      );
      return;
    }

    ok(res, {
      status: 'ready',
      mongo: 'up',
      redis: 'up',
      version: API_VERSION
    });
  });

  router.use('/auth', createAuthRouter());
  router.use('/users', createUsersRouter());
  router.use('/kyc', createKycRouter());
  router.use('/categories', createCategoriesRouter());
  router.use('/geo', createGeoRouter());
  router.use('/media', createMediaRouter());
  router.use('/listings', createListingsRouter());
  router.use('/seller', createSellerRouter());
  router.use('/chats', createChatsRouter());
  router.use('/reviews', createReviewsRouter());
  router.use('/reports', createReportsRouter());
  router.use('/appeals', createAppealsRouter());
  router.use('/notifications', createNotificationsRouter());
  router.use('/admin', createAdminRouter());

  return router;
}
