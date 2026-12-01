import {
  createChatThreadSchema,
  listChatMessagesQuerySchema,
  listChatThreadsQuerySchema,
  objectIdSchema,
  respondToOfferSchema,
  sendMessageSchema
} from '@becha-kena/shared';
import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../../utils/asyncHandler.js';
import {
  createChatThreadController,
  listChatMessagesController,
  listChatThreadsController,
  respondToOfferController,
  sendChatMessageController
} from '../../controllers/chats.controller.js';
import { guards } from '../../middlewares/auth.js';
import { requireIdempotency } from '../../middlewares/idempotency.js';
import { rateLimit } from '../../middlewares/rateLimit.js';
import { validate } from '../../middlewares/validate.js';

export function createChatsRouter(): Router {
  const router = Router();
  const threadIdParamSchema = z.object({ id: objectIdSchema });
  const offerParamSchema = z.object({ id: objectIdSchema, offerId: objectIdSchema });

  router.post(
    '/threads',
    ...guards.user,
    validate({ body: createChatThreadSchema }),
    asyncHandler(createChatThreadController)
  );

  router.get(
    '/threads',
    ...guards.user,
    validate({ query: listChatThreadsQuerySchema }),
    asyncHandler(listChatThreadsController)
  );

  router.get(
    '/threads/:id/messages',
    ...guards.user,
    validate({ params: threadIdParamSchema, query: listChatMessagesQuerySchema }),
    asyncHandler(listChatMessagesController)
  );

  router.post(
    '/threads/:id/messages',
    ...guards.user,
    rateLimit({
      dimensions: (req) => [
        { key: `rl:chat_msg:user:${req.user?.id ?? 'anon'}`, limit: 30, windowSec: 60 }
      ],
      message: 'You are sending messages too quickly. Please wait a few seconds.'
    }),
    requireIdempotency({ optional: true }),
    validate({ params: threadIdParamSchema, body: sendMessageSchema }),
    asyncHandler(sendChatMessageController)
  );

  router.post(
    '/threads/:id/offers/:offerId/respond',
    ...guards.user,
    validate({ params: offerParamSchema, body: respondToOfferSchema }),
    asyncHandler(respondToOfferController)
  );

  return router;
}
