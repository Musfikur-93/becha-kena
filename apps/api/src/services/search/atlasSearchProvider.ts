import { LIMITS, type ListingCondition } from '@becha-kena/shared';
import type { PipelineStage, Types } from 'mongoose';

import { Listing } from '../../models/index.js';

import { encodeSearchCursor } from './cursor.js';
import type {
  ProviderSearchOutput,
  ResolvedSearchParams,
  SearchListingCard,
  SearchProvider
} from './types.js';

interface AtlasAggregatedRow {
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
  maskedPhone: string;
  sellerSnapshot: {
    displayName: string;
    isSellerVerified: boolean;
    trustScore: number;
    avatarUrl?: string | null;
  };
  createdAt: Date;
}

/**
 * Pure builder exposed for unit-testing the Atlas Search M10 `$search` pipeline JSON
 * (database.md §4.2, prompt.md B12).
 */
export function buildAtlasSearchPipeline(params: ResolvedSearchParams): PipelineStage[] {
  const filterClauses: Record<string, unknown>[] = [
    { equals: { path: 'status', value: 'active' } }
  ];

  if (params.categoryIds && params.categoryIds.length > 0) {
    filterClauses.push({
      in: { path: 'categoryId', value: params.categoryIds }
    });
  }

  if (params.condition) {
    filterClauses.push({
      equals: { path: 'condition', value: params.condition }
    });
  }

  if (params.minPrice !== undefined || params.maxPrice !== undefined) {
    filterClauses.push({
      range: {
        path: 'price',
        gte: params.minPrice ?? 0,
        lte: params.maxPrice ?? LIMITS.PRICE_MAX_BDT
      }
    });
  }

  if (params.center && params.radiusKm > 0) {
    filterClauses.push({
      geoWithin: {
        path: 'location',
        circle: {
          center: { type: 'Point', coordinates: params.center },
          radius: params.radiusKm * 1000
        }
      }
    });
  }

  if (params.applyAddressFilter) {
    if (params.division) filterClauses.push({ equals: { path: 'address.division', value: params.division } });
    if (params.district) filterClauses.push({ equals: { path: 'address.district', value: params.district } });
    if (params.thana) filterClauses.push({ equals: { path: 'address.thana', value: params.thana } });
  }

  for (const [key, val] of Object.entries(params.attributes)) {
    filterClauses.push({ equals: { path: `attributes.${key}`, value: val } });
  }

  const compound: Record<string, unknown> = {
    filter: filterClauses
  };

  if (params.q) {
    compound['must'] = [
      {
        compound: {
          should: [
            {
              text: {
                query: params.q,
                path: ['title', 'description'],
                fuzzy: { maxEdits: 1 }
              }
            },
            {
              autocomplete: {
                query: params.q,
                path: 'title'
              }
            }
          ],
          minimumShouldMatch: 1
        }
      }
    ];
  }

  const sortStage: Record<string, 1 | -1> =
    params.sort === 'price_asc'
      ? { price: 1, _id: 1 }
      : params.sort === 'price_desc'
        ? { price: -1, _id: -1 }
        : { createdAt: -1, _id: -1 };

  return [
    {
      $search: {
        index: 'listing_search_v1',
        compound
      }
    } as unknown as PipelineStage,
    { $sort: sortStage },
    { $limit: params.limit + 1 },
    {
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
        maskedPhone: {
          $concat: [{ $substrCP: ['$contactPhone', 0, 6] }, 'XX-XXXXXX']
        },
        sellerSnapshot: 1,
        createdAt: 1
      }
    }
  ];
}

export class AtlasSearchProvider implements SearchProvider {
  async search(params: ResolvedSearchParams): Promise<ProviderSearchOutput> {
    const pipeline = buildAtlasSearchPipeline(params);
    const rows = await Listing.aggregate<AtlasAggregatedRow>(pipeline);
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
      distanceKm: null,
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
      if (params.sort === 'price_asc' || params.sort === 'price_desc') {
        nextCursor = encodeSearchCursor({
          sort: params.sort,
          price: last.price,
          id: lastId
        });
      } else {
        nextCursor = encodeSearchCursor({
          sort: 'newest',
          createdAt: new Date(last.createdAt).toISOString(),
          id: lastId
        });
      }
    }

    return { items, nextCursor, hasMore };
  }
}
