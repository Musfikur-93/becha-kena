import type {
  CreateChatThreadDto,
  ListChatMessagesQueryDto,
  ListChatThreadsQueryDto,
  RespondToOfferDto,
  SendMessageDto
} from '@becha-kena/shared';
import type { Request, Response } from 'express';

import { chatService } from '../../services/chat.service.js';
import { AppError } from '../../utils/AppError.js';
import { created, ok } from '../../utils/response.js';

export const createChatThreadController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const dto = req.body as CreateChatThreadDto;
  const result = await chatService.findOrCreateThread(req.user.id, dto.listingId);
  if (result.created) {
    created(res, result.thread);
    return;
  }
  ok(res, result.thread);
};

export const listChatThreadsController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const query = req.query as unknown as ListChatThreadsQueryDto;
  const result = await chatService.listThreads(req.user.id, query);
  ok(res, result.threads, result.meta);
};

export const listChatMessagesController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const threadId = req.params['id'] as string;
  const query = req.query as unknown as ListChatMessagesQueryDto;
  const result = await chatService.getMessages(req.user.id, threadId, query);
  ok(res, result.messages, result.meta);
};

export const sendChatMessageController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const threadId = req.params['id'] as string;
  const dto = req.body as SendMessageDto;
  const result = await chatService.sendMessage(req.user.id, threadId, dto);
  created(res, result.message);
};

export const respondToOfferController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const threadId = req.params['id'] as string;
  const offerId = req.params['offerId'] as string;
  const dto = req.body as RespondToOfferDto;
  const data = await chatService.respondToOffer(req.user.id, threadId, offerId, dto);
  ok(res, data);
};
