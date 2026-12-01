import type { DeleteAccountDto, UpdateProfileDto } from '@becha-kena/shared';
import type { Request, Response } from 'express';

import { clearAuthCookies } from '../../services/token.service.js';
import { userService } from '../../services/user.service.js';
import { AppError } from '../../utils/AppError.js';
import { ok } from '../../utils/response.js';

export const getMeController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const data = await userService.getMe(req.user.id);
  ok(res, data);
};

export const updateMeController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const dto = req.body as UpdateProfileDto;
  const data = await userService.updateMe(req.user.id, dto);
  ok(res, data);
};

export const getPublicProfileController = async (req: Request, res: Response): Promise<void> => {
  const id = req.params['id'] as string;
  const data = await userService.getPublicProfile(id);
  ok(res, data);
};

export const deleteMeController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const dto = req.body as DeleteAccountDto;
  const data = await userService.deleteMe(req.user.id, dto);
  clearAuthCookies(res);
  ok(res, data);
};
