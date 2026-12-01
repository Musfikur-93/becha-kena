import type {
  CreateReviewDto,
  ListReviewsQueryDto,
  UpdateReviewDto
} from '@becha-kena/shared';
import type { Request, Response } from 'express';

import { reviewService } from '../../services/review.service.js';
import { AppError } from '../../utils/AppError.js';
import { created, ok } from '../../utils/response.js';

export const createReviewController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const listingId = req.params['id'] as string;
  const dto = req.body as CreateReviewDto;
  const data = await reviewService.createReview(req.user.id, listingId, dto);
  created(res, data);
};

export const updateReviewController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const reviewId = req.params['id'] as string;
  const dto = req.body as UpdateReviewDto;
  const data = await reviewService.updateReview(req.user.id, reviewId, dto);
  ok(res, data);
};

export const listSellerReviewsController = async (req: Request, res: Response): Promise<void> => {
  const sellerId = req.params['id'] as string;
  const query = req.query as unknown as ListReviewsQueryDto;
  const result = await reviewService.listSellerReviews(sellerId, query);
  ok(res, result.data, result.meta);
};
