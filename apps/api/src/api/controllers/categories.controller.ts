import type { Request, Response } from 'express';

import { categoryService } from '../../services/category.service.js';
import { ok } from '../../utils/response.js';

export const listCategoriesController = async (_req: Request, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  const tree = await categoryService.getTree();
  ok(res, tree);
};

export const getCategoryBySlugController = async (req: Request, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  const slug = req.params['slug'] as string;
  const cat = await categoryService.getBySlug(slug);
  ok(res, cat);
};
