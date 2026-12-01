import type { ListNotificationsQueryDto } from '@becha-kena/shared';
import type { Request, Response } from 'express';

import { notificationService } from '../../services/notification.service.js';
import { AppError } from '../../utils/AppError.js';
import { ok } from '../../utils/response.js';

export const listNotificationsController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const query = req.query as unknown as ListNotificationsQueryDto;
  const result = await notificationService.listForUser(req.user.id, query);
  ok(res, result.data, result.meta);
};

export const markNotificationReadController = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const id = req.params['id'] as string;
  const data = await notificationService.markRead(req.user.id, id);
  ok(res, data);
};

export const markAllNotificationsReadController = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const data = await notificationService.markAllRead(req.user.id);
  ok(res, data);
};
