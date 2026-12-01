import { ERROR_CODES } from '@becha-kena/shared';

import { getRedis } from '../config/redis.js';
import { Category, type ICategory } from '../models/index.js';
import { categoryRepository } from '../repositories/index.js';
import { AppError } from '../utils/AppError.js';

export interface CategoryTreeNode {
  _id: string;
  name: string;
  slug: string;
  level: 1 | 2 | 3;
  parentId: string | null;
  minPriceBDT: number;
  maxPriceBDT: number | null;
  attributeSchema: ICategory['attributeSchema'];
  iconUrl: string | null;
  sortOrder: number;
  children: CategoryTreeNode[];
}

const CATEGORIES_TREE_CACHE_KEY = 'categories:tree';
const CATEGORIES_CACHE_TTL_SEC = 3600;

export class CategoryService {
  async getTree(): Promise<CategoryTreeNode[]> {
    const redis = getRedis();
    const cached = await redis.get(CATEGORIES_TREE_CACHE_KEY);
    if (cached) {
      return JSON.parse(cached) as CategoryTreeNode[];
    }

    const docs = await categoryRepository.findAllActiveSorted();
    const nodeMap = new Map<string, CategoryTreeNode>();

    for (const doc of docs) {
      const id = doc._id.toString();
      nodeMap.set(id, {
        _id: id,
        name: doc.name,
        slug: doc.slug,
        level: doc.level,
        parentId: doc.parentId ? doc.parentId.toString() : null,
        minPriceBDT: doc.minPriceBDT,
        maxPriceBDT: doc.maxPriceBDT ?? null,
        attributeSchema: doc.attributeSchema ?? [],
        iconUrl: doc.iconUrl ?? null,
        sortOrder: doc.sortOrder,
        children: []
      });
    }

    const roots: CategoryTreeNode[] = [];
    for (const node of nodeMap.values()) {
      if (node.parentId && nodeMap.has(node.parentId)) {
        nodeMap.get(node.parentId)?.children.push(node);
      } else if (!node.parentId) {
        roots.push(node);
      }
    }

    const sortNodes = (nodes: CategoryTreeNode[]): void => {
      nodes.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
      for (const n of nodes) {
        if (n.children.length > 0) sortNodes(n.children);
      }
    };
    sortNodes(roots);

    await redis.set(
      CATEGORIES_TREE_CACHE_KEY,
      JSON.stringify(roots),
      'EX',
      CATEGORIES_CACHE_TTL_SEC
    );
    return roots;
  }

  async getBySlug(slug: string): Promise<CategoryTreeNode> {
    const tree = await this.getTree();
    const targetSlug = slug.toLowerCase();

    const findInTree = (nodes: CategoryTreeNode[]): CategoryTreeNode | null => {
      for (const n of nodes) {
        if (n.slug === targetSlug) return n;
        const child = findInTree(n.children);
        if (child) return child;
      }
      return null;
    };

    const found = findInTree(tree);
    if (!found) {
      throw AppError.notFound(`Category '${slug}' not found.`);
    }
    return found;
  }

  async getLeafForListing(categoryId: string): Promise<ICategory> {
    const category = await Category.findOne({ _id: categoryId, isActive: true });
    if (!category) {
      throw AppError.badRequest(
        'Selected category does not exist or is inactive.',
        ERROR_CODES.VALIDATION_ERROR,
        [{ field: 'categoryId', code: 'INVALID_CATEGORY', message: 'Invalid or inactive category.' }]
      );
    }

    const hasActiveChild = await Category.exists({
      parentId: category._id,
      isActive: true
    });
    if (hasActiveChild) {
      throw AppError.badRequest(
        'Please select a specific sub-category before publishing a listing.',
        ERROR_CODES.VALIDATION_ERROR,
        [
          {
            field: 'categoryId',
            code: 'NON_LEAF_CATEGORY',
            message: 'Listings must belong to a leaf category.'
          }
        ]
      );
    }

    return category;
  }

  async getDescendantCategoryIds(slugOrId: string): Promise<string[]> {
    const tree = await this.getTree();
    const lower = slugOrId.toLowerCase();

    const collectIds = (node: CategoryTreeNode): string[] => [
      node._id,
      ...node.children.flatMap((c) => collectIds(c))
    ];

    const findNode = (nodes: CategoryTreeNode[]): CategoryTreeNode | null => {
      for (const n of nodes) {
        if (n.slug === lower || n._id === slugOrId) return n;
        const hit = findNode(n.children);
        if (hit) return hit;
      }
      return null;
    };

    const match = findNode(tree);
    return match ? collectIds(match) : [];
  }

  async invalidateTree(): Promise<void> {
    await getRedis().del(CATEGORIES_TREE_CACHE_KEY);
  }
}

export const categoryService = new CategoryService();
