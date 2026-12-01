import {
  ERROR_CODES,
  type PdpQueryDto,
  type SearchListingsQueryDto,
  type SearchSort
} from '@becha-kena/shared';
import { Types } from 'mongoose';

import { config } from '../../config/env.js';
import { getRedis } from '../../config/redis.js';
import { Listing } from '../../models/index.js';
import { AppError } from '../../utils/AppError.js';
import { maskPhoneNumber } from '../../utils/phoneMask.js';
import { categoryService } from '../category.service.js';
import { geoService, haversineDistanceKm } from '../geo.service.js';

import { AtlasSearchProvider } from './atlasSearchProvider.js';
import { decodeSearchCursor } from './cursor.js';
import { LocalGeoSearchProvider } from './localGeoSearchProvider.js';
import type {
  ResolvedSearchParams,
  SearchListingCard,
  SearchProvider
} from './types.js';

const EXPANSION_MAP: Partial<Record<number, number>> = {
  2: 10,
  5: 10,
  10: 25
};

function parseAttributeFilters(rawAttributes?: string): Record<string, string | number | boolean> {
  if (!rawAttributes) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawAttributes);
  } catch {
    throw AppError.badRequest('attributes filter must be valid JSON.', ERROR_CODES.VALIDATION_ERROR, [
      { field: 'attributes', code: ERROR_CODES.VALIDATION_ERROR, message: 'Invalid JSON.' }
    ]);
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw AppError.badRequest('attributes filter must be a JSON object.', ERROR_CODES.VALIDATION_ERROR);
  }

  const sanitized: Record<string, string | number | boolean> = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (!/^[a-zA-Z0-9_]{1,40}$/.test(key)) {
      throw AppError.badRequest(`Invalid attribute key "${key}".`, ERROR_CODES.VALIDATION_ERROR);
    }
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      sanitized[key] = val;
    }
  }
  return sanitized;
}

export class SearchService {
  private readonly provider: SearchProvider;

  constructor(provider?: SearchProvider) {
    this.provider =
      provider ??
      (config.SEARCH_PROVIDER === 'atlas'
        ? new AtlasSearchProvider()
        : new LocalGeoSearchProvider());
  }

  async searchListings(query: SearchListingsQueryDto): Promise<{
    items: SearchListingCard[];
    nextCursor: string | null;
    hasMore: boolean;
    expandedRadiusKm: number | null;
  }> {
    if ((query.lat !== undefined) !== (query.lng !== undefined)) {
      throw AppError.badRequest(
        'Both lat and lng must be provided together.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    if (query.minPrice !== undefined && query.maxPrice !== undefined && query.minPrice > query.maxPrice) {
      throw AppError.badRequest(
        'minPrice cannot be greater than maxPrice.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    let center: [number, number] | null = null;
    let applyAddressFilter = false;

    if (query.lat !== undefined && query.lng !== undefined) {
      center = [query.lng, query.lat];
    } else if (query.division && query.district && query.thana) {
      center = geoService.thanaCentroid(query.division, query.district, query.thana);
      applyAddressFilter = query.radiusKm === 0;
    } else if (query.division && query.district) {
      center = geoService.districtCentroid(query.division, query.district);
      applyAddressFilter = !center || query.radiusKm === 0;
    } else if (query.division || query.district || query.thana) {
      applyAddressFilter = true;
    }

    const effectiveSort: SearchSort =
      query.sort === 'nearest' && !center ? 'newest' : query.sort;

    const rawCategoryIds = query.categorySlug
      ? await categoryService.getDescendantCategoryIds(query.categorySlug)
      : undefined;

    if (query.categorySlug && (!rawCategoryIds || rawCategoryIds.length === 0)) {
      return {
        items: [],
        nextCursor: null,
        hasMore: false,
        expandedRadiusKm: null
      };
    }

    const categoryIds = rawCategoryIds?.map((id) => new Types.ObjectId(id));

    const attributes = parseAttributeFilters(query.attributes);
    const decodedCursor = query.cursor
      ? decodeSearchCursor(query.cursor, effectiveSort)
      : undefined;

    const resolved: ResolvedSearchParams = {
      q: query.q,
      categoryIds,
      center,
      radiusKm: center ? query.radiusKm : 0,
      division: query.division,
      district: query.district,
      thana: query.thana,
      applyAddressFilter,
      condition: query.condition,
      minPrice: query.minPrice,
      maxPrice: query.maxPrice,
      attributes,
      sort: effectiveSort,
      cursor: decodedCursor,
      limit: query.limit
    };

    let result = await this.provider.search(resolved);
    let expandedRadiusKm: number | null = null;

    // FR-GEO-02: Auto-radius expansion when first page inside a circle radius returns 0 matches
    if (!query.cursor && center && result.items.length === 0 && resolved.radiusKm > 0) {
      const nextTier = EXPANSION_MAP[resolved.radiusKm];
      if (nextTier !== undefined) {
        const expandedResult = await this.provider.search({
          ...resolved,
          radiusKm: nextTier
        });
        if (expandedResult.items.length > 0) {
          result = expandedResult;
          expandedRadiusKm = nextTier;
        }
      }
    }

    return {
      items: result.items,
      nextCursor: result.nextCursor,
      hasMore: result.hasMore,
      expandedRadiusKm
    };
  }

  async getPublicListingById(
    listingId: string,
    viewerId: string | undefined,
    query: PdpQueryDto
  ): Promise<{
    data: Record<string, unknown>;
    etag: string;
  }> {
    if ((query.lat !== undefined) !== (query.lng !== undefined)) {
      throw AppError.badRequest(
        'Both lat and lng must be provided together.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const listing = await Listing.findById(listingId);
    if (!listing) {
      throw AppError.notFound('Listing not found.');
    }

    const isOwner = Boolean(viewerId && listing.sellerId.toString() === viewerId);

    if (listing.status === 'sold' || listing.status === 'deleted') {
      throw AppError.gone('This listing is no longer available.');
    }
    if ((listing.status === 'draft' || listing.status === 'expired') && !isOwner) {
      throw AppError.notFound('Listing not found.');
    }

    const redis = getRedis();
    const idStr = listing._id.toString();
    const viewsKey = `views:${idStr}`;

    if (viewerId && !isOwner) {
      const dedupeKey = `viewed:${idStr}:${viewerId}`;
      const acquired = await redis.set(dedupeKey, '1', 'EX', 1800, 'NX');
      if (acquired === 'OK') {
        await redis.incr(viewsKey);
      }
    } else if (!viewerId) {
      await redis.incr(`guest_views:${idStr}`);
    }

    const pendingViewsRaw = await redis.get(viewsKey);
    const pendingViews = pendingViewsRaw ? Number.parseInt(pendingViewsRaw, 10) || 0 : 0;
    const effectiveViewsCount = listing.viewsCount + pendingViews;

    let distanceKm: number | null = null;
    if (query.lat !== undefined && query.lng !== undefined) {
      const [listingLng, listingLat] = listing.location.coordinates;
      const km = haversineDistanceKm(query.lng, query.lat, listingLng, listingLat);
      distanceKm = Math.round(km * 10) / 10;
    }

    const attributesObj =
      listing.attributes instanceof Map
        ? Object.fromEntries(listing.attributes.entries())
        : ((listing.attributes as unknown as Record<string, unknown>) ?? {});

    const viewBucket = Math.floor(effectiveViewsCount / 10);
    const etag = `W/"${idStr}-${listing.__v ?? 0}-${viewBucket}"`;

    return {
      etag,
      data: {
        _id: idStr,
        sellerId: listing.sellerId.toString(),
        categoryId: listing.categoryId.toString(),
        title: listing.title,
        description: listing.description,
        condition: listing.condition,
        price: listing.price,
        isNegotiable: listing.isNegotiable,
        maskedPhone: maskPhoneNumber(listing.contactPhone),
        address: listing.address,
        distanceKm,
        attributes: attributesObj,
        images: listing.images.map((img) => ({
          cdnUrl: img.cdnUrl,
          r2Key: img.r2Key,
          sortOrder: img.sortOrder
        })),
        coverImageUrl: listing.coverImageUrl,
        sellerSnapshot: {
          displayName: listing.sellerSnapshot.displayName,
          isSellerVerified: listing.sellerSnapshot.isSellerVerified,
          trustScore: listing.sellerSnapshot.trustScore,
          avatarUrl: listing.sellerSnapshot.avatarUrl ?? null
        },
        status: listing.status,
        viewsCount: effectiveViewsCount,
        isOwner,
        expiresAt: listing.expiresAt.toISOString(),
        createdAt: listing.createdAt.toISOString()
      }
    };
  }
}

export const searchService = new SearchService();
