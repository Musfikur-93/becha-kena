import type {
  ConfirmPurchaseDto,
  CreateListingDto,
  MarkSoldDto,
  PdpQueryDto,
  SearchListingsQueryDto,
  UpdateListingDto
} from '@becha-kena/shared';
import type { Request, Response } from 'express';

import { dealService } from '../../services/deal.service.js';
import { listingService } from '../../services/listing.service.js';
import { revealService } from '../../services/reveal.service.js';
import { searchService } from '../../services/search/search.service.js';
import { AppError } from '../../utils/AppError.js';
import { created, ok } from '../../utils/response.js';

export const searchListingsController = async (req: Request, res: Response): Promise<void> => {
  const query = req.query as unknown as SearchListingsQueryDto;
  const result = await searchService.searchListings(query);
  ok(res, result.items, {
    nextCursor: result.nextCursor,
    hasMore: result.hasMore,
    expandedRadiusKm: result.expandedRadiusKm
  });
};

export const getListingByIdController = async (req: Request, res: Response): Promise<void> => {
  const id = req.params['id'] as string;
  const query = req.query as unknown as PdpQueryDto;
  const result = await searchService.getPublicListingById(id, req.user?.id, query);

  res.setHeader('ETag', result.etag);
  if (req.headers['if-none-match'] === result.etag) {
    res.status(304).end();
    return;
  }

  ok(res, result.data);
};

export const revealPhoneController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const id = req.params['id'] as string;
  const deviceId = req.deviceId ?? req.user.deviceId ?? 'unknown';
  const data = await revealService.revealPhone(id, req.user.id, deviceId, req.ip);
  res.setHeader('Cache-Control', 'no-store');
  ok(res, data);
};

export const getEligibleBuyersController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const id = req.params['id'] as string;
  const data = await dealService.getEligibleBuyers(req.user.id, id);
  ok(res, data);
};

export const markSoldController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const id = req.params['id'] as string;
  const dto = req.body as MarkSoldDto;
  const data = await dealService.markSold(req.user.id, id, dto);
  ok(res, data);
};

export const confirmPurchaseController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const id = req.params['id'] as string;
  const dto = req.body as ConfirmPurchaseDto;
  const data = await dealService.confirmPurchase(req.user.id, id, dto);
  ok(res, data);
};

export const createListingController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const dto = req.body as CreateListingDto;
  const data = await listingService.create(req.user.id, dto);
  created(res, data);
};

export const updateListingController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const id = req.params['id'] as string;
  const dto = req.body as UpdateListingDto;
  const data = await listingService.update(req.user.id, id, dto);
  ok(res, data);
};

export const deleteListingController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const id = req.params['id'] as string;
  const data = await listingService.remove(req.user.id, id);
  ok(res, data);
};

export const renewListingController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw AppError.unauthorized();
  const id = req.params['id'] as string;
  const data = await listingService.renew(req.user.id, id);
  ok(res, data);
};
