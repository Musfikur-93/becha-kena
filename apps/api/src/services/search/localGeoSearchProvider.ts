import { LIMITS, type ListingCondition } from '@becha-kena/shared';
import { Types, type PipelineStage } from 'mongoose';

import { Listing } from '../../models/index.js';
import { escapeRegex } from '../../utils/phoneMask.js';

import { encodeSearchCursor } from './cursor.js';
import type {
  DecodedSearchCursor,
  ProviderSearchOutput,
  ResolvedSearchParams,
  SearchListingCard,
  SearchProvider
} from './types.js';

interface AggregatedListingRow {
  _id: Types.ObjectId;
  title: string;
  price: number;
  condition: ListingCondition;
  isNegotiable: boolean;
  coverImageUrl: string;
  images: Array<{ cdnUrl: string; sortOrder: number }>;
  address: {
    division: string;
    district: string;
    thana: string;
  };
  distanceMeters?: number | null;
  maskedPhone: string;
  sellerSnapshot: {
    displayName: string;
    isSellerVerified: boolean;
    trustScore: number;
    avatarUrl?: string | null;
  };
  createdAt: Date;
}

function buildBaseMatch(params: ResolvedSearchParams): Record<string, unknown> {
  const query: Record<string, unknown> = { status: 'active' };

  if (params.categoryIds && params.categoryIds.length > 0) {
    query['categoryId'] = { $in: params.categoryIds };
  }

  if (params.condition) {
    query['condition'] = params.condition;
  }

  if (params.minPrice !== undefined || params.maxPrice !== undefined) {
    query['price'] = {
      $gte: params.minPrice ?? 0,
      $lte: params.maxPrice ?? LIMITS.PRICE_MAX_BDT
    };
  }

  if (params.applyAddressFilter) {
    if (params.division) query['address.division'] = params.division;
    if (params.district) query['address.district'] = params.district;
    if (params.thana) query['address.thana'] = params.thana;
  }

  for (const [key, val] of Object.entries(params.attributes)) {
    query[`attributes.${key}`] = val;
  }

  if (params.q) {
    const safeRegex = new RegExp(escapeRegex(params.q), 'i');
    query['$or'] = [{ title: safeRegex }, { description: safeRegex }];
  }

  return query;
}

function buildCursorMatch(cursor: DecodedSearchCursor): Record<string, unknown> {
  const cursorId = new Types.ObjectId(cursor.id);

  switch (cursor.sort) {
    case 'nearest':
      return {
        $or: [
          { distanceMeters: { $gt: cursor.distanceMeters } },
          { distanceMeters: cursor.distanceMeters, _id: { $gt: cursorId } }
        ]
      };
    case 'newest': {
      const createdAtDate = new Date(cursor.createdAt);
      return {
        $or: [
          { createdAt: { $lt: createdAtDate } },
          { createdAt: createdAtDate, _id: { $lt: cursorId } }
        ]
      };
    }
    case 'price_asc':
      return {
        $or: [
          { price: { $gt: cursor.price } },
          { price: cursor.price, _id: { $gt: cursorId } }
        ]
      };
    case 'price_desc':
      return {
        $or: [
          { price: { $lt: cursor.price } },
          { price: cursor.price, _id: { $lt: cursorId } }
        ]
      };
  }
}

function getSortStage(sort: ResolvedSearchParams['sort']): Record<string, 1 | -1> {
  switch (sort) {
    case 'nearest':
      return { distanceMeters: 1, _id: 1 };
    case 'newest':
      return { createdAt: -1, _id: -1 };
    case 'price_asc':
      return { price: 1, _id: 1 };
    case 'price_desc':
      return { price: -1, _id: -1 };
  }
}

export class LocalGeoSearchProvider implements SearchProvider {
  async search(params: ResolvedSearchParams): Promise<ProviderSearchOutput> {
    const baseQuery = buildBaseMatch(params);
    const pipeline: PipelineStage[] = [];

    if (params.center) {
      pipeline.push({
        $geoNear: {
          near: { type: 'Point', coordinates: params.center },
          distanceField: 'distanceMeters',
          spherical: true,
          ...(params.radiusKm > 0 ? { maxDistance: params.radiusKm * 1000 } : {}),
          query: baseQuery
        }
      });
    } else {
      pipeline.push({ $match: baseQuery });
      pipeline.push({ $addFields: { distanceMeters: null } });
    }

    if (params.cursor) {
      pipeline.push({ $match: buildCursorMatch(params.cursor) });
    }

    pipeline.push({ $sort: getSortStage(params.sort) });
    pipeline.push({ $limit: params.limit + 1 });

    pipeline.push({
      $project: {
        title: 1,
        price: 1,
        condition: 1,
        isNegotiable: 1,
        coverImageUrl: 1,
        images: {
          $map: {
            input: { $slice: ['$images', 1] },
            as: 'img',
            in: { cdnUrl: '$$img.cdnUrl', sortOrder: '$$img.sortOrder' }
          }
        },
        address: 1,
        distanceMeters: 1,
        maskedPhone: {
          $concat: [{ $substrCP: ['$contactPhone', 0, 6] }, 'XX-XXXXXX']
        },
        sellerSnapshot: 1,
        createdAt: 1
      }
    });

    const rows = await Listing.aggregate<AggregatedListingRow>(pipeline);
    const hasMore = rows.length > params.limit;
    const pageRows = hasMore ? rows.slice(0, params.limit) : rows;

    const items: SearchListingCard[] = pageRows.map((row) => ({
      _id: row._id.toString(),
      title: row.title,
      price: row.price,
      condition: row.condition,
      isNegotiable: row.isNegotiable,
      coverImageUrl: row.coverImageUrl,
      images: row.images ?? [],
      address: row.address,
      distanceKm:
        typeof row.distanceMeters === 'number'
          ? Math.round((row.distanceMeters / 1000) * 10) / 10
          : null,
      maskedPhone: row.maskedPhone,
      sellerSnapshot: {
        displayName: row.sellerSnapshot.displayName,
        isSellerVerified: row.sellerSnapshot.isSellerVerified,
        trustScore: row.sellerSnapshot.trustScore,
        avatarUrl: row.sellerSnapshot.avatarUrl ?? null
      },
      createdAt: new Date(row.createdAt).toISOString()
    }));

    let nextCursor: string | null = null;
    const last = hasMore ? pageRows.at(-1) : undefined;
    if (last) {
      const lastId = last._id.toString();
      if (params.sort === 'nearest') {
        nextCursor = encodeSearchCursor({
          sort: 'nearest',
          distanceMeters: last.distanceMeters ?? 0,
          id: lastId
        });
      } else if (params.sort === 'newest') {
        nextCursor = encodeSearchCursor({
          sort: 'newest',
          createdAt: new Date(last.createdAt).toISOString(),
          id: lastId
        });
      } else {
        nextCursor = encodeSearchCursor({
          sort: params.sort,
          price: last.price,
          id: lastId
        });
      }
    }

    return { items, nextCursor, hasMore };
  }
}
